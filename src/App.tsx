import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  SUITE_SOURCES,
  SuiteBridgeReceiver,
  configForSource,
  sessionIdForSuiteChannel,
  sourceAllowsOrigin,
  type BridgeEvent,
  type MasterInsertState,
  type SuiteSourceConfig,
} from "./audio/bridge";
import {
  MAX_FADER_DB,
  MIN_FADER_DB,
  MixerEngine,
  type ChannelSettings,
  type ChannelSnapshot,
  type MeterReading,
} from "./audio/mixer";
import { MIXBOY_MIDI_BUSES, type MixBoyMidiBus } from "./midi/protocol";
import { MAX_TRANSPORT_BPM, MIN_TRANSPORT_BPM, type MixBoyTransportSnapshot } from "./midi/transport";
import {
  PrintRecorder,
  singleDownloadName,
  zipDownloadName,
  type PrintBus,
  type PrintProgress,
  type PrintResult,
} from "./audio/recorder";
import { buildPrintZip } from "./audio/print-download";
import { buildProjectArchive, readProjectArchive, type PreparedProject } from "./project/archive";
import { captureProjectInput } from "./project/capture";
import { ProjectFormatError } from "./project/format";
import {
  DEFAULT_PROJECT_NAME,
  buildDockedManifest,
  fxInputsFromDocked,
  mutationMarksDirty,
  projectDownloadName,
  reconnectPlaceholders,
  sanitizeProjectName,
  type ProjectMutation,
  type ReconnectPlaceholder,
} from "./project/session";

type MixerState = "off" | "suspended" | "running" | "interrupted" | "closed";
type BridgeState = Exclude<BridgeEvent["type"], "midi">;

interface DockedSource {
  config: SuiteSourceConfig;
  sessionId: string;
  instanceNumber: number;
  name: string;
  reloadRevision: number;
}

interface Notice {
  tone: "info" | "error" | "success";
  text: string;
}

interface WakeLockLike extends EventTarget {
  released: boolean;
  release(): Promise<void>;
}

interface FxRoutingProps {
  sessionId: string;
  sources: ChannelSnapshot[];
  selected: readonly string[];
  onToggle: (channelId: string, selected: boolean) => void;
  /** True while this FxBoy is the master insert: per-track selection is locked. */
  masterInsert?: boolean;
}

const EMPTY_METER: MeterReading = { peak: 0, rms: 0, clipped: false };
const SETTINGS_KEY = "mixboy-strip-settings-v1";

function newSessionId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function newDockedSource(
  config: SuiteSourceConfig,
  sessionId: string,
  current: readonly DockedSource[],
): DockedSource {
  const usedNumbers = new Set(
    current
      .filter((source) => source.config.id === config.id)
      .map((source) => source.instanceNumber),
  );
  let instanceNumber = 1;
  while (usedNumbers.has(instanceNumber)) instanceNumber += 1;
  return {
    config,
    sessionId,
    instanceNumber,
    name: instanceNumber === 1 ? config.name : `${config.name} ${instanceNumber}`,
    reloadRevision: 0,
  };
}

function levelPercent(value: number): number {
  if (value <= 0.0001) return 0;
  const db = 20 * Math.log10(value);
  return Math.max(0, Math.min(100, ((db + 54) / 54) * 100));
}

function formatDb(db: number): string {
  return db <= MIN_FADER_DB ? "−∞" : `${db > 0 ? "+" : ""}${db.toFixed(db % 1 ? 1 : 0)}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function sourceIcon(kind: ChannelSnapshot["kind"]): string {
  return { device: "IN", computer: "SYS", file: "WAV", tone: "1K", suite: "BOY" }[kind];
}

function loadSavedSettings(channel: ChannelSnapshot): Partial<ChannelSettings> | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<
      string,
      Partial<ChannelSettings>
    >;
    return saved[`${channel.kind}:${channel.name}`];
  } catch {
    return undefined;
  }
}

function persistSettings(channel: ChannelSnapshot): void {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<
      string,
      Partial<ChannelSettings>
    >;
    saved[`${channel.kind}:${channel.name}`] = {
      trimDb: channel.trimDb,
      faderDb: channel.faderDb,
      pan: channel.pan,
      muted: channel.muted,
      solo: channel.solo,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
  } catch {
    // Mixer settings are a convenience; storage denial must never stop audio.
  }
}

function Meter({ reading, label }: { reading: MeterReading; label: string }) {
  const height = levelPercent(Math.max(reading.rms * 1.7, reading.peak * 0.5));
  return (
    <div className="meter-shell" aria-label={`${label} level ${Math.round(height)} percent`}>
      <div className="meter-scale" aria-hidden="true">
        <span>0</span>
        <span>6</span>
        <span>18</span>
        <span>36</span>
      </div>
      <div className="meter-track" aria-hidden="true">
        <div className={`meter-fill ${reading.clipped ? "is-clipped" : ""}`} style={{ height: `${height}%` }} />
        <i className="meter-mark mark-a" />
        <i className="meter-mark mark-b" />
        <i className="meter-mark mark-c" />
      </div>
    </div>
  );
}

interface ReconnectProps {
  kind: "device" | "computer";
  label: string;
  busy: boolean;
  onReconnect: () => void;
}

function ChannelStrip({
  channel,
  meter,
  index,
  onUpdate,
  onRemove,
  onToggleFile,
  onToggleLoop,
  fxRouting,
  reconnect,
}: {
  channel: ChannelSnapshot;
  meter: MeterReading;
  index: number;
  onUpdate: (id: string, patch: Partial<ChannelSettings>) => void;
  onRemove: (channel: ChannelSnapshot) => void;
  onToggleFile: (id: string) => void;
  onToggleLoop: (id: string, loop: boolean) => void;
  fxRouting?: FxRoutingProps;
  reconnect?: ReconnectProps;
}) {
  return (
    <article className={`channel-strip channel-${channel.kind}`} data-testid="channel-strip">
      <div className="strip-screws" aria-hidden="true"><i /><i /></div>
      <header className="strip-header">
        <span className="channel-number">{String(index + 1).padStart(2, "0")}</span>
        <span className={`source-health health-${channel.status}`} title={channel.detail}>
          {channel.status}
        </span>
        <button className="strip-remove" onClick={() => onRemove(channel)} aria-label={`Remove ${channel.name}`}>
          ×
        </button>
      </header>

      <input
        className="channel-name"
        value={channel.name}
        maxLength={48}
        aria-label={`Channel ${index + 1} name`}
        onChange={(event) => onUpdate(channel.id, { name: event.target.value })}
      />
      <div className="source-badge"><span>{fxRouting ? "FX" : sourceIcon(channel.kind)}</span>{fxRouting ? "return" : channel.kind}</div>

      {reconnect && channel.status === "waiting" && (
        <div className="reconnect-control" data-testid="reconnect-control">
          <span className="reconnect-flag">DISCONNECTED · SAVED</span>
          <button
            className="reconnect-button"
            onClick={reconnect.onReconnect}
            disabled={reconnect.busy}
            aria-busy={reconnect.busy}
            aria-label={`Reconnect ${channel.name}`}
          >
            {reconnect.busy
              ? "WAITING FOR SOURCE…"
              : reconnect.kind === "computer"
                ? "RECONNECT · SHARE AUDIO"
                : "RECONNECT INPUT"}
          </button>
          <small>{reconnect.kind === "computer"
            ? "Re-share a tab/window/system audio. Nothing was saved but the strip settings."
            : "Choose the input again. Permissions and streams are never saved."}</small>
        </div>
      )}

      {fxRouting && fxRouting.masterInsert && (
        <div className="fx-routing fx-routing--master" role="note">
          <b>MASTER INSERT</b>
          <small>Processing MixBoy’s master bus. Per-track inputs are disabled until you turn the master insert off.</small>
        </div>
      )}
      {fxRouting && !fxRouting.masterInsert && (
        <details className="fx-routing">
          <summary aria-label={`Choose inputs for ${channel.name}`}>
            <span>INPUTS</span><b>{fxRouting.selected.length}</b>
          </summary>
          <fieldset>
            <legend>Send tracks to {channel.name}</legend>
            {fxRouting.sources.length ? fxRouting.sources.map((source) => (
              <label key={source.id}>
                <input
                  type="checkbox"
                  checked={fxRouting.selected.includes(source.id)}
                  onChange={(event) => fxRouting.onToggle(source.id, event.target.checked)}
                />
                <span>{source.name}</span>
              </label>
            )) : <p>Add a source track, then select it here.</p>}
            <small>Source faders set dry level. This return fader sets the processed level.</small>
          </fieldset>
        </details>
      )}

      <label className="trim-control">
        <span>TRIM</span>
        <input
          type="range"
          min={-18}
          max={18}
          step={0.5}
          value={channel.trimDb}
          aria-label={`${channel.name} trim`}
          onChange={(event) => onUpdate(channel.id, { trimDb: Number(event.target.value) })}
        />
        <output>{formatDb(channel.trimDb)}</output>
      </label>

      <label className="pan-control">
        <span>PAN</span>
        <input
          type="range"
          min={-1}
          max={1}
          step={0.01}
          value={channel.pan}
          aria-label={`${channel.name} pan`}
          onDoubleClick={() => onUpdate(channel.id, { pan: 0 })}
          onChange={(event) => onUpdate(channel.id, { pan: Number(event.target.value) })}
          style={{ "--pan": `${(channel.pan + 1) * 50}%` } as React.CSSProperties}
        />
        <output>{channel.pan === 0 ? "C" : `${channel.pan < 0 ? "L" : "R"}${Math.round(Math.abs(channel.pan) * 100)}`}</output>
      </label>

      {channel.kind === "file" && (
        <div className="deck-controls">
          <button className={channel.playing ? "active" : ""} onClick={() => onToggleFile(channel.id)}>
            {channel.playing ? "PAUSE" : "PLAY"}
          </button>
          <button className={channel.loop ? "active" : ""} onClick={() => onToggleLoop(channel.id, !channel.loop)}>
            LOOP
          </button>
        </div>
      )}

      <div className="strip-core">
        <Meter reading={meter} label={channel.name} />
        <div className="fader-block">
          <div className="fader-ticks" aria-hidden="true">
            <span>+6</span><span>0</span><span>−6</span><span>−18</span><span>−36</span><span>∞</span>
          </div>
          <input
            className="fader"
            type="range"
            min={MIN_FADER_DB}
            max={MAX_FADER_DB}
            step={0.5}
            value={channel.faderDb}
            aria-label={`${channel.name} level`}
            onDoubleClick={() => onUpdate(channel.id, { faderDb: 0 })}
            onChange={(event) => onUpdate(channel.id, { faderDb: Number(event.target.value) })}
          />
          <output className="fader-readout">{formatDb(channel.faderDb)}</output>
        </div>
      </div>

      <div className="switch-bank">
        <button
          className={`solo-switch ${channel.solo ? "active" : ""}`}
          aria-pressed={channel.solo}
          onClick={() => onUpdate(channel.id, { solo: !channel.solo })}
        >
          SOLO
        </button>
        <button
          className={`mute-switch ${channel.muted ? "active" : ""}`}
          aria-pressed={channel.muted}
          onClick={() => onUpdate(channel.id, { muted: !channel.muted })}
        >
          MUTE
        </button>
      </div>
      <p className="strip-detail" title={channel.detail}>{channel.detail ?? "Audio source"}</p>
    </article>
  );
}

interface MasterFxOption {
  sessionId: string;
  label: string;
  connected: boolean;
}

interface MasterFxView {
  state: MasterInsertState;
  sessionId: string | null;
  reason?: string;
  options: MasterFxOption[];
}

const MASTER_FX_PILL: Record<MasterInsertState, string> = {
  off: "OFF",
  engaging: "CONNECTING",
  engaged: "LIVE",
  bypassed: "BYPASS",
  failed: "DRY",
};

function masterFxDetail(view: MasterFxView): string {
  switch (view.state) {
    case "engaged":
      return "Processed master is live — replacing the dry mix before the limiter.";
    case "bypassed":
      return "Route held live but parked on the dry master.";
    case "failed":
      return view.reason ?? "Insert failed open to the dry master.";
    case "engaging":
      return "Waiting for a matching-rate FxBoy return before engaging…";
    default:
      return "The master runs dry — no FxBoy insert.";
  }
}

function MasterStrip({
  meter,
  masterDb,
  dimmed,
  printing,
  outputs,
  outputId,
  outputSupported,
  outputPickerSupported,
  masterFx,
  onMaster,
  onDim,
  onPrint,
  onOutput,
  onChooseOutput,
  onSelectMasterFx,
  onRetryMasterFx,
  onToggleMasterFxBypass,
  onOpenMasterFx,
}: {
  meter: MeterReading;
  masterDb: number;
  dimmed: boolean;
  printing: boolean;
  outputs: MediaDeviceInfo[];
  outputId: string;
  outputSupported: boolean;
  outputPickerSupported: boolean;
  masterFx: MasterFxView;
  onMaster: (db: number) => void;
  onDim: () => void;
  onPrint: () => void;
  onOutput: (id: string) => void;
  onChooseOutput: () => void;
  onSelectMasterFx: (sessionId: string | null) => void;
  onRetryMasterFx: () => void;
  onToggleMasterFxBypass: () => void;
  onOpenMasterFx: (sessionId: string) => void;
}) {
  const fxEngaged = masterFx.state === "engaged";
  const fxBypassed = masterFx.state === "bypassed";
  const fxLive = fxEngaged || fxBypassed;
  return (
    <article className="channel-strip master-strip" data-testid="master-strip">
      <div className="strip-screws" aria-hidden="true"><i /><i /></div>
      <header className="strip-header master-header"><span>MASTER</span><b>2 BUS</b></header>
      <div className="master-legend">MIXBOY OUTPUT</div>
      <div className="master-limiter"><span>LIMITER</span><b className={meter.clipped ? "active" : ""}>SAFE</b></div>
      <div className="strip-core master-core">
        <Meter reading={meter} label="Master" />
        <div className="fader-block">
          <div className="fader-ticks" aria-hidden="true">
            <span>+6</span><span>0</span><span>−6</span><span>−18</span><span>−36</span><span>∞</span>
          </div>
          <input
            className="fader master-fader"
            type="range"
            min={MIN_FADER_DB}
            max={MAX_FADER_DB}
            step={0.5}
            value={masterDb}
            aria-label="Master level"
            onDoubleClick={() => onMaster(0)}
            onChange={(event) => onMaster(Number(event.target.value))}
          />
          <output className="fader-readout">{formatDb(masterDb)}</output>
        </div>
      </div>
      <div className="master-actions">
        <button className={dimmed ? "active" : ""} onClick={onDim} aria-pressed={dimmed}>DIM −20</button>
        <button
          className={`record-button ${printing ? "active" : ""}`}
          onClick={onPrint}
          aria-haspopup="dialog"
          aria-pressed={printing}
        >
          <i />{printing ? "PRINTING…" : "PRINT"}
        </button>
      </div>
      <section className="master-fx" data-state={masterFx.state} aria-label="Master FX insert">
        <div className="master-fx__head">
          <span>MASTER FX</span>
          <b className={`master-fx__pill master-fx__pill--${masterFx.state}`}>{MASTER_FX_PILL[masterFx.state]}</b>
        </div>
        <label className="master-fx__select">
          <span className="sr-only">Master FX insert source</span>
          <select
            value={masterFx.sessionId ?? ""}
            onChange={(event) => onSelectMasterFx(event.target.value || null)}
          >
            <option value="">Off · dry master</option>
            {masterFx.options.map((option) => (
              <option key={option.sessionId} value={option.sessionId}>
                {option.label}{option.connected ? "" : " · waiting"}
              </option>
            ))}
          </select>
        </label>
        {masterFx.options.length === 0 && (
          <small className="master-fx__hint">Dock FxBoy to insert it on the master bus.</small>
        )}
        {masterFx.sessionId && (
          <>
            <div className="master-fx__route" aria-hidden="true">
              <span>MIX</span>
              <i className={fxLive ? "on" : ""} />
              <span className={fxEngaged ? "lit" : ""}>FX</span>
              <i className={fxLive ? "on" : ""} />
              <span>LIM</span>
            </div>
            <div className="master-fx__actions">
              <button
                type="button"
                className={fxBypassed ? "active" : ""}
                onClick={onToggleMasterFxBypass}
                disabled={!fxLive}
                aria-pressed={fxBypassed}
              >
                BYPASS
              </button>
              <button type="button" onClick={() => masterFx.sessionId && onOpenMasterFx(masterFx.sessionId)}>
                OPEN FX
              </button>
              {masterFx.state === "failed" && (
                <button type="button" className="master-fx__retry" onClick={onRetryMasterFx}>
                  RETRY
                </button>
              )}
            </div>
          </>
        )}
        <p className="master-fx__status" role="status">{masterFxDetail(masterFx)}</p>
      </section>
      <label className="output-select">
        <span>MONITOR OUT</span>
        <select value={outputId} disabled={!outputSupported} onChange={(event) => onOutput(event.target.value)}>
          <option value="">System default</option>
          {outputs.filter((device) => device.deviceId !== "default").map((device) => (
            <option key={device.deviceId} value={device.deviceId}>{device.label || `Output ${device.deviceId.slice(0, 5)}`}</option>
          ))}
        </select>
        {!outputSupported && <small>Browser uses system output</small>}
      </label>
      {outputSupported && outputPickerSupported && (
        <button className="output-chooser" onClick={onChooseOutput}>＋ CHOOSE OUTPUT</button>
      )}
    </article>
  );
}

function PrintPanel({
  open,
  channels,
  selection,
  printing,
  preparing,
  progress,
  onToggle,
  onStart,
  onStop,
  onCancel,
  onClose,
}: {
  open: boolean;
  channels: ChannelSnapshot[];
  selection: Set<string>;
  printing: boolean;
  preparing: boolean;
  progress: PrintProgress | null;
  onToggle: (key: string, selected: boolean) => void;
  onStart: () => void;
  onStop: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  const selectedCount = selection.size;
  const seconds = Math.floor(progress?.seconds ?? 0);
  const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <div className="drawer-backdrop" role="presentation" onMouseDown={onClose}>
      <aside
        className="print-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="print-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div><span className="eyebrow">PRINT TO DISK</span><h2 id="print-title">Print master &amp; stems</h2></div>
          <button className="drawer-close" onClick={onClose} aria-label="Close print panel">×</button>
        </header>

        <p className="print-explainer">
          MixBoy prints real-time <b>24-bit PCM WAV</b> at the live engine sample rate — no lossy
          fallback. The <b>Master</b> is tapped post-fader and post safety-limiter but before DIM and
          monitor output. Each <b>channel</b> is tapped post-trim, pan, mute/solo, and fader, before
          the master. Choose one target for a single .wav, or several for a ZIP of stems plus
          master.wav.
        </p>

        <fieldset className="print-buses" disabled={printing || preparing}>
          <legend>Buses to print</legend>
          <label className="print-bus">
            <input
              type="checkbox"
              checked={selection.has("master")}
              onChange={(event) => onToggle("master", event.target.checked)}
            />
            <span><b>Master</b><small>Post-limiter, pre-DIM stereo mix</small></span>
          </label>
          {channels.map((channel) => (
            <label className="print-bus" key={channel.id}>
              <input
                type="checkbox"
                checked={selection.has(channel.id)}
                onChange={(event) => onToggle(channel.id, event.target.checked)}
              />
              <span><b>{channel.name}</b><small>Post-fader stem · {sourceIcon(channel.kind)}</small></span>
            </label>
          ))}
        </fieldset>

        <div className="print-status" aria-live="polite">
          {printing ? (
            <>
              <span className="print-live"><i />PRINTING {clock}</span>
              <span>{progress ? formatBytes(progress.bytes) : "0 B"} captured · {selectedCount} bus{selectedCount === 1 ? "" : "es"}</span>
              {progress?.nearingLimit && (
                <strong className="print-warn">Approaching the {formatBytes(progress.limitBytes)} safe limit — it will stop automatically.</strong>
              )}
            </>
          ) : preparing ? (
            <span className="print-live"><i />Preparing WAV files…</span>
          ) : (
            <span>
              {selectedCount
                ? `${selectedCount} bus${selectedCount === 1 ? "" : "es"} selected · ${selectedCount > 1 ? "downloads a ZIP" : "downloads one .wav"}`
                : "Select the master or a channel to print."}
            </span>
          )}
        </div>

        <div className="print-actions">
          {printing ? (
            <>
              <button className="print-stop" onClick={onStop} autoFocus>STOP &amp; SAVE</button>
              <button className="print-cancel" onClick={onCancel}>DISCARD TAKE</button>
            </>
          ) : (
            <button className="print-start" onClick={onStart} disabled={!selectedCount || preparing}>
              {preparing ? "PREPARING…" : "START PRINT"}
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

function SourceDrawer({
  open,
  inputs,
  scanning,
  onClose,
  onScan,
  onDevice,
  onComputer,
  onFile,
  onTone,
  onSuite,
}: {
  open: boolean;
  inputs: MediaDeviceInfo[];
  scanning: boolean;
  onClose: () => void;
  onScan: () => void;
  onDevice: (device: MediaDeviceInfo) => void;
  onComputer: () => void;
  onFile: (files: FileList | null) => void;
  onTone: () => void;
  onSuite: (source: SuiteSourceConfig) => void;
}) {
  const [sourceMode, setSourceMode] = useState<"local" | "suite">("local");

  useEffect(() => {
    if (open) setSourceMode("local");
  }, [open]);

  if (!open) return null;
  return (
    <div className="drawer-backdrop" role="presentation" onMouseDown={onClose}>
      <aside className="source-drawer" role="dialog" aria-modal="true" aria-labelledby="source-title" onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span className="eyebrow">PATCH BAY</span><h2 id="source-title">Add a source</h2></div>
          <button className="drawer-close" onClick={onClose} aria-label="Close source picker">×</button>
        </header>

        <nav className="source-mode" aria-label="Source type">
          <button
            className={sourceMode === "local" ? "active" : ""}
            aria-pressed={sourceMode === "local"}
            onClick={() => setSourceMode("local")}
          >
            <span>01</span><b>LOCAL AUDIO</b><small>Inputs, files, tab + system</small>
          </button>
          <button
            className={sourceMode === "suite" ? "active" : ""}
            aria-pressed={sourceMode === "suite"}
            onClick={() => setSourceMode("suite")}
          >
            <span>02</span><b>BOY TOOLS</b><small>Dock instruments + route audio</small>
          </button>
        </nav>

        {sourceMode === "local" ? (
          <>
            <section className="source-section source-mode-panel">
              <div className="section-heading"><b>THIS COMPUTER</b><span>Nothing is uploaded</span></div>
              <div className="source-grid">
                <button className="source-option" onClick={onComputer}>
                  <i className="option-icon screen-icon" aria-hidden="true" /><b>Computer / tab audio</b>
                  <span>Choose a browser tab, window, or system audio source. Local playback suppression is requested.</span><em>SHARE AUDIO</em>
                </button>
                <label className="source-option file-option">
                  <i className="option-icon file-icon" aria-hidden="true" /><b>Audio file</b>
                  <span>Drop a WAV, MP3, M4A, FLAC, or any format your browser can decode.</span><em>CHOOSE FILE</em>
                  <input type="file" accept="audio/*,.wav,.mp3,.m4a,.flac,.aiff,.ogg" multiple onChange={(event) => onFile(event.target.files)} />
                </label>
                <button className="source-option" onClick={onTone}>
                  <i className="option-icon tone-icon" aria-hidden="true" /><b>Line-check tone</b>
                  <span>A quiet 440 Hz oscillator for checking faders, pan, output, and recording.</span><em>ADD TONE</em>
                </button>
              </div>
            </section>

            <section className="source-section device-section">
              <div className="section-heading"><b>AUDIO INPUTS</b><span>Microphones, interfaces, and virtual loopback devices</span></div>
              {!inputs.length ? (
                <button className="scan-button" disabled={scanning} onClick={onScan}>
                  <i className={scanning ? "spin" : ""} />{scanning ? "Asking for device access…" : "Find audio inputs"}
                </button>
              ) : (
                <div className="device-list">
                  {inputs.map((device, index) => (
                    <button key={device.deviceId} onClick={() => onDevice(device)}>
                      <span>{String(index + 1).padStart(2, "0")}</span><b>{device.label || `Audio input ${index + 1}`}</b><em>PATCH IN</em>
                    </button>
                  ))}
                  <button className="rescan" onClick={onScan}>↻ rescan</button>
                </div>
              )}
              <p className="device-note">For app-by-app system audio on macOS, a virtual device such as BlackHole or Loopback will appear here.</p>
            </section>
          </>
        ) : (
          <section className="source-section suite-section source-mode-panel">
            <div className="section-heading"><b>BOY SUITE</b><span>Add multiple copies · route MIDI over buses A–D</span></div>
            <div className="suite-cards">
              {SUITE_SOURCES.map((source) => (
                <button key={source.id} className="suite-card" style={{ "--source-color": source.color } as React.CSSProperties} onClick={() => onSuite(source)}>
                  <span className="suite-patch" aria-hidden="true"><i /><i /></span>
                  <b>{source.shortName}</b><small>{source.description}</small><em>DOCK NEW COPY</em>
                </button>
              ))}
            </div>
          </section>
        )}
      </aside>
    </div>
  );
}

function SourceDock({
  sources,
  activeSessionId,
  open,
  expanded,
  bridgeStates,
  midiActivity,
  controlLock,
  onActive,
  onClosePanel,
  onToggleExpanded,
  onReload,
  onRemove,
  onFrameReady,
  onControlLock,
}: {
  sources: DockedSource[];
  activeSessionId: string | null;
  open: boolean;
  expanded: boolean;
  bridgeStates: Partial<Record<string, BridgeState>>;
  midiActivity: Record<MixBoyMidiBus, number>;
  controlLock: string | null;
  onActive: (sessionId: string) => void;
  onClosePanel: () => void;
  onToggleExpanded: () => void;
  onReload: (sessionId: string) => void;
  onRemove: (sessionId: string) => void;
  onFrameReady: (source: DockedSource, frame: HTMLIFrameElement) => void;
  onControlLock: (sessionId: string | null) => void;
}) {
  if (!sources.length) return null;
  return (
    <section className={`source-dock ${open ? "is-open" : ""} ${expanded ? "is-expanded" : ""}`} aria-label="Foreground source dock">
      <header className="dock-header">
        <div className="dock-title"><span>LIVE ROOM</span><b>Foreground source dock</b></div>
        <nav aria-label="Docked instruments">
          {sources.map((source) => {
            const repeated = sources.some(
              (candidate) => candidate.sessionId !== source.sessionId && candidate.config.id === source.config.id,
            );
            return (
              <button
                key={source.sessionId}
                className={activeSessionId === source.sessionId ? "active" : ""}
                onClick={() => onActive(source.sessionId)}
                aria-label={`Show ${source.name}`}
              >
                <i style={{ background: source.config.color }} />
                {source.config.shortName}{repeated ? ` ${source.instanceNumber}` : ""}
                <span className={`dock-health ${bridgeStates[source.sessionId] ?? "connecting"}`} />
              </button>
            );
          })}
        </nav>
        <div className="dock-window-controls">
          <button className="dock-expand" onClick={onToggleExpanded} aria-label={expanded ? "Restore source dock" : "Expand source dock"} aria-pressed={expanded}>
            {expanded ? "RESTORE" : "EXPAND"}
          </button>
          <button className="dock-panel-close" onClick={onClosePanel} aria-label="Collapse source dock">→</button>
        </div>
      </header>
      <div className="dock-stage">
        {sources.map((source) => (
          <div key={source.sessionId} className={`dock-frame-wrap ${activeSessionId === source.sessionId ? "active" : "parked"}`} aria-hidden={activeSessionId !== source.sessionId}>
            <div className="dock-frame-toolbar">
              <span>{source.name} stays mounted while you mix.</span>
              <button
                className={`control-lock ${controlLock === source.sessionId ? "active" : ""}`}
                onClick={() => onControlLock(controlLock === source.sessionId ? null : source.sessionId)}
                aria-pressed={controlLock === source.sessionId}
                aria-label={`${controlLock === source.sessionId ? "Unlock" : "Lock"} keyboard performance input ${controlLock === source.sessionId ? "from" : "to"} ${source.name}`}
              >
                {controlLock === source.sessionId ? "⌨ LOCKED · ESC" : "⌨ LOCK KEYS"}
              </button>
              <a href={source.config.url} target="_blank" rel="noreferrer">open window ↗</a>
              <button onClick={() => onReload(source.sessionId)} aria-label={`Retry ${source.name} connection`}>retry</button>
              <button onClick={() => onRemove(source.sessionId)}>remove</button>
            </div>
            <iframe
              key={`${source.sessionId}:${source.reloadRevision}`}
              title={`${source.name} source dock`}
              src={`${source.config.url}?mixboy=1&session=${encodeURIComponent(source.sessionId)}`}
              allow="autoplay; midi; microphone; speaker-selection; bluetooth"
              onLoad={(event) => onFrameReady(source, event.currentTarget)}
            />
          </div>
        ))}
      </div>
      <footer>
        <i />
        <span className="dock-persistence">
          {controlLock
            ? `Keyboard locked to ${sources.find((source) => source.sessionId === controlLock)?.name ?? "source"}. Escape unlocks.`
            : "These tools stay mounted; audio and MIDI continue when another strip is selected."}
        </span>
        <span className="midi-buses" aria-label="MixBoy internal MIDI buses">
          <b>4 MIDI BUSES</b>
          {MIXBOY_MIDI_BUSES.map((bus) => (
            <em key={`${bus}-${midiActivity[bus]}`} className={midiActivity[bus] ? "pulse" : ""}>
              {bus}
            </em>
          ))}
        </span>
      </footer>
    </section>
  );
}

export default function App() {
  const mixerRef = useRef<MixerEngine | null>(null);
  const bridgeRef = useRef<SuiteBridgeReceiver | null>(null);
  const openerHandledRef = useRef(false);
  const wakeLockRef = useRef<WakeLockLike | null>(null);
  const fileInputBusyRef = useRef(false);
  const savingRef = useRef(false);
  const loadingRef = useRef(false);
  const printerRef = useRef<PrintRecorder | null>(null);
  const printBusesRef = useRef<PrintBus[]>([]);
  const printingRef = useRef(false);
  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const projectCreatedAtRef = useRef<string | null>(null);
  const [mixerState, setMixerState] = useState<MixerState>("off");
  const [channels, setChannels] = useState<ChannelSnapshot[]>([]);
  const [meters, setMeters] = useState<Record<string, MeterReading>>({});
  const [masterMeter, setMasterMeter] = useState<MeterReading>(EMPTY_METER);
  const [masterDb, setMasterDb] = useState(0);
  const [dimmed, setDimmed] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [printPreparing, setPrintPreparing] = useState(false);
  const [printSelection, setPrintSelection] = useState<Set<string>>(() => new Set(["master"]));
  const [printProgress, setPrintProgress] = useState<PrintProgress | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [scanning, setScanning] = useState(false);
  const [outputId, setOutputId] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [docked, setDocked] = useState<DockedSource[]>([]);
  const [dockOpen, setDockOpen] = useState(false);
  const [dockExpanded, setDockExpanded] = useState(false);
  const [activeDock, setActiveDock] = useState<string | null>(null);
  const [bridgeStates, setBridgeStates] = useState<Partial<Record<string, BridgeState>>>({});
  const [fxInputs, setFxInputs] = useState<Record<string, string[]>>({});
  const [masterInsert, setMasterInsert] = useState<{
    sessionId: string | null;
    state: MasterInsertState;
    reason?: string;
  }>({ sessionId: null, state: "off" });
  const [midiActivity, setMidiActivity] = useState<Record<MixBoyMidiBus, number>>({
    A: 0,
    B: 0,
    C: 0,
    D: 0,
  });
  const [transport, setTransport] = useState<MixBoyTransportSnapshot>({
    playing: false,
    bpm: 120,
    revision: 0,
    positionBeats: 0,
    changedAt: 0,
  });
  const [controlLock, setControlLock] = useState<string | null>(null);
  const [wakeLocked, setWakeLocked] = useState(false);
  const [projectName, setProjectName] = useState(DEFAULT_PROJECT_NAME);
  const [dirty, setDirty] = useState(false);
  const [projectBusy, setProjectBusy] = useState<null | "save" | "load">(null);
  const [reconnects, setReconnects] = useState<Record<string, ReconnectPlaceholder>>({});
  const [reconnecting, setReconnecting] = useState<string[]>([]);

  const touch = useCallback((mutation: ProjectMutation) => {
    if (mutationMarksDirty(mutation)) setDirty(true);
  }, []);

  const syncChannels = useCallback(() => {
    const mixer = mixerRef.current;
    if (mixer) setChannels(mixer.getSnapshots());
  }, []);

  const handleBridgeEvent = useCallback((event: BridgeEvent) => {
    if (event.type === "midi") {
      setMidiActivity((current) => ({ ...current, [event.bus]: current[event.bus] + 1 }));
      return;
    }
    if (event.type === "master-insert") {
      setMasterInsert({ sessionId: event.sessionId, state: event.state, reason: event.reason });
      syncChannels();
      return;
    }
    setBridgeStates((current) => ({ ...current, [event.sessionId]: event.type }));
    syncChannels();
    if (event.type === "connected") setNotice({ tone: "success", text: `${configForSource(event.sourceId)?.name} is arriving at MixBoy.` });
    if (event.type === "error") setNotice({ tone: "error", text: event.message });
  }, [syncChannels]);

  const instantiateEngine = useCallback((): MixerEngine => {
    const mixer = new MixerEngine();
    mixerRef.current = mixer;
    bridgeRef.current = new SuiteBridgeReceiver(mixer, handleBridgeEvent);
    const savedTempo = Number(localStorage.getItem("mixboy-tempo-v1") ?? 120);
    setTransport(bridgeRef.current.setTransportBpm(savedTempo));
    const syncState = () => setMixerState(mixer.context.state as MixerState);
    mixer.context.addEventListener("statechange", syncState);
    syncState();
    return mixer;
  }, [handleBridgeEvent]);

  const ensureMixer = useCallback((): MixerEngine => {
    return mixerRef.current ?? instantiateEngine();
  }, [instantiateEngine]);

  const wakeMixer = useCallback(async () => {
    try {
      const mixer = ensureMixer();
      await mixer.resume();
      setMixerState(mixer.context.state as MixerState);
      return mixer;
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not start browser audio." });
      throw caught;
    }
  }, [ensureMixer]);

  const applySaved = useCallback((snapshot: ChannelSnapshot) => {
    const saved = loadSavedSettings(snapshot);
    if (saved && mixerRef.current) mixerRef.current.updateChannel(snapshot.id, saved);
    syncChannels();
  }, [syncChannels]);

  const refreshDevices = useCallback(async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    setInputs(devices.filter((device) => device.kind === "audioinput"));
    setOutputs(devices.filter((device) => device.kind === "audiooutput"));
  }, []);

  useEffect(() => {
    let frame = 0;
    let last = 0;
    const paint = (time: number) => {
      const mixer = mixerRef.current;
      if (mixer && time - last > 55) {
        last = time;
        const next: Record<string, MeterReading> = {};
        for (const channel of mixer.getSnapshots()) next[channel.id] = mixer.getMeter(channel.id);
        setMeters(next);
        setMasterMeter(mixer.getMasterMeter());
        setChannels(mixer.getSnapshots());
      }
      frame = requestAnimationFrame(paint);
    };
    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    void refreshDevices().catch(() => undefined);
  }, [refreshDevices]);

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const handler = () => void refreshDevices().catch(() => undefined);
    navigator.mediaDevices.addEventListener("devicechange", handler);
    return () => navigator.mediaDevices.removeEventListener("devicechange", handler);
  }, [refreshDevices]);

  const requestWakeLock = useCallback(async () => {
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockLike> } };
    if (!nav.wakeLock || document.visibilityState !== "visible" || !channels.length) return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    try {
      const sentinel = await nav.wakeLock.request("screen");
      wakeLockRef.current = sentinel;
      setWakeLocked(true);
      sentinel.addEventListener("release", () => setWakeLocked(false), { once: true });
    } catch {
      setWakeLocked(false);
    }
  }, [channels.length]);

  useEffect(() => {
    if (channels.length) void requestWakeLock();
    else if (wakeLockRef.current) {
      void wakeLockRef.current.release();
      wakeLockRef.current = null;
      setWakeLocked(false);
    }
  }, [channels.length, requestWakeLock]);

  useEffect(() => {
    const handler = () => {
      if (document.visibilityState === "visible") void requestWakeLock();
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, [requestWakeLock]);

  useEffect(() => {
    printingRef.current = printing;
  }, [printing]);

  useEffect(() => () => { printerRef.current?.dispose(); }, []);

  useEffect(() => {
    if (!dockExpanded) return;
    const restore = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDockExpanded(false);
    };
    window.addEventListener("keydown", restore);
    return () => window.removeEventListener("keydown", restore);
  }, [dockExpanded]);

  useEffect(() => {
    if (!controlLock) return;
    const bridge = bridgeRef.current;
    const lockedSource = docked.find((source) => source.sessionId === controlLock);
    if (!bridge || !lockedSource) {
      setControlLock(null);
      return;
    }
    const held = new Set<string>();
    const release = () => {
      held.clear();
      bridge.sendControlInput(controlLock, { event: "release" });
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && event.type === "keydown") {
        event.preventDefault();
        event.stopImmediatePropagation();
        release();
        setControlLock(null);
        setNotice({ tone: "info", text: `Keyboard unlocked from ${lockedSource.name}.` });
        return;
      }
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      const editable = target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ||
        (target instanceof HTMLInputElement && !["range", "checkbox", "radio", "button", "submit", "reset"].includes(target.type)) ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (event.type === "keydown" && editable && !held.has(event.code)) return;
      if (event.type === "keyup" && !held.has(event.code)) return;
      if (event.type === "keydown") held.add(event.code);
      else held.delete(event.code);
      if (!bridge.sendControlInput(controlLock, {
        event: event.type as "keydown" | "keyup",
        key: event.key,
        code: event.code,
        repeat: event.repeat,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
      })) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("keyup", handleKey, true);
    window.addEventListener("blur", release);
    const releaseWhenHidden = () => { if (document.visibilityState !== "visible") release(); };
    document.addEventListener("visibilitychange", releaseWhenHidden);
    return () => {
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("keyup", handleKey, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", releaseWhenHidden);
      release();
    };
  }, [controlLock, docked]);

  useEffect(() => {
    if (openerHandledRef.current) return;
    openerHandledRef.current = true;
    const params = new URLSearchParams(location.search);
    const sourceId = params.get("source");
    const sourceOrigin = params.get("sourceOrigin");
    const sessionId = params.get("session");
    const config = configForSource(sourceId);
    if (!config || !sourceOrigin || !sessionId || !window.opener) return;
    if (!sourceAllowsOrigin(config.id, sourceOrigin) || sessionId.length > 128) {
      setNotice({ tone: "error", text: "MixBoy refused an untrusted source handoff." });
      return;
    }
    const mixer = ensureMixer();
    bridgeRef.current?.connectSuite(config, window.opener, sourceOrigin, sessionId);
    void mixer.resume().catch(() => undefined);
    setNotice({ tone: "info", text: `Pairing with ${config.name}. Keep this mixer window open.` });
    syncChannels();
  }, [ensureMixer, syncChannels]);

  useEffect(() => () => {
    const bridge = bridgeRef.current;
    const mixer = mixerRef.current;
    bridgeRef.current = null;
    mixerRef.current = null;
    openerHandledRef.current = false;
    bridge?.destroy();
    void mixer?.close();
    void wakeLockRef.current?.release();
    wakeLockRef.current = null;
  }, []);

  const addDevice = async (device: MediaDeviceInfo) => {
    try {
      const mixer = await wakeMixer();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: device.deviceId ? { exact: device.deviceId } : undefined,
          echoCancellation: { ideal: false },
          noiseSuppression: { ideal: false },
          autoGainControl: { ideal: false },
        },
      });
      const track = stream.getAudioTracks()[0];
      const snapshot = mixer.addStream(stream, {
        kind: "device",
        name: device.label || track?.label || "Audio input",
        detail: "Direct device input · processing requested off",
      });
      applySaved(snapshot);
      touch("add-source");
      setSourceOpen(false);
      setNotice({ tone: "success", text: `${snapshot.name} is patched in.` });
      await refreshDevices();
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not open that audio input." });
    }
  };

  const scanInputs = async () => {
    setScanning(true);
    try {
      const permission = await navigator.mediaDevices.getUserMedia({ audio: true });
      permission.getTracks().forEach((track) => track.stop());
      await refreshDevices();
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Audio device permission was not granted." });
    } finally {
      setScanning(false);
    }
  };

  const addComputerAudio = async () => {
    try {
      const mixer = await wakeMixer();
      const constraints = navigator.mediaDevices.getSupportedConstraints() as MediaTrackSupportedConstraints & {
        suppressLocalAudioPlayback?: boolean;
      };
      const audio: MediaTrackConstraints & { suppressLocalAudioPlayback?: boolean } = {};
      if (constraints.suppressLocalAudioPlayback) audio.suppressLocalAudioPlayback = true;
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio,
        // Chromium hints; browsers that do not implement them safely ignore them.
        systemAudio: "include",
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
      } as DisplayMediaStreamOptions);
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error("That shared surface did not include audio. Choose a tab with “Share tab audio,” or use an audio input/virtual loopback device.");
      }
      const track = stream.getAudioTracks()[0];
      const snapshot = mixer.addStream(stream, {
        kind: "computer",
        name: track.label || "Computer audio",
        detail: constraints.suppressLocalAudioPlayback ? "Tab/system capture · local playback suppressed" : "Tab/system capture",
      });
      applySaved(snapshot);
      touch("add-source");
      setSourceOpen(false);
      setNotice({ tone: "success", text: "Computer audio is patched in. Avoid capturing MixBoy itself to prevent feedback." });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "NotAllowedError") return;
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Computer audio capture failed." });
    }
  };

  const addFiles = async (files: FileList | File[] | null) => {
    if (!files?.length || fileInputBusyRef.current) return;
    fileInputBusyRef.current = true;
    try {
      const mixer = await wakeMixer();
      for (const file of Array.from(files)) {
        const snapshot = await mixer.addFile(file);
        applySaved(snapshot);
      }
      touch("add-source");
      setSourceOpen(false);
      setNotice({ tone: "success", text: `${files.length} local audio ${files.length === 1 ? "file" : "files"} added.` });
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "The browser could not decode that file." });
    } finally {
      fileInputBusyRef.current = false;
    }
  };

  const addTone = async () => {
    const mixer = await wakeMixer();
    const snapshot = mixer.addTone();
    applySaved(snapshot);
    touch("add-source");
    setSourceOpen(false);
    setNotice({ tone: "info", text: "Quiet 440 Hz line-check tone added." });
  };

  const addSuite = async (config: SuiteSourceConfig) => {
    await wakeMixer();
    const sessionId = newSessionId();
    setDocked((current) => [...current, newDockedSource(config, sessionId, current)]);
    touch("dock");
    setActiveDock(sessionId);
    setDockOpen(true);
    setSourceOpen(false);
    setNotice({ tone: "info", text: `A new ${config.name} copy is loading in the source dock. Enable audio there, then select MixBoy output.` });
  };

  const handleFrameReady = (source: DockedSource, frame: HTMLIFrameElement) => {
    if (!frame.contentWindow) return;
    bridgeRef.current?.connectSuite(
      source.config,
      frame.contentWindow,
      new URL(source.config.url).origin,
      source.sessionId,
      source.name,
    );
    if (source.config.id === "fxboy") {
      bridgeRef.current?.setFxInsertSources(source.sessionId, fxInputs[source.sessionId] ?? []);
    }
    syncChannels();
  };

  const pruneFxInputSelections = (removedChannelId: string) => {
    setFxInputs((current) => {
      const next: Record<string, string[]> = {};
      for (const [sessionId, ids] of Object.entries(current)) {
        const filtered = ids.filter((id) => id !== removedChannelId);
        next[sessionId] = bridgeRef.current?.setFxInsertSources(sessionId, filtered) ?? filtered;
      }
      return next;
    });
  };

  const removeDocked = (sessionId: string) => {
    if (controlLock === sessionId) setControlLock(null);
    bridgeRef.current?.disconnectSession(sessionId);
    pruneFxInputSelections(`suite:${sessionId}`);
    const remaining = docked.filter((source) => source.sessionId !== sessionId);
    setDocked(remaining);
    if (!remaining.length) setDockExpanded(false);
    setActiveDock((current) => {
      if (current !== sessionId) return current;
      return remaining[0]?.sessionId ?? null;
    });
    setBridgeStates((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    setFxInputs((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    touch("dock");
    syncChannels();
  };

  const retryDocked = (sessionId: string) => {
    bridgeRef.current?.disconnectSession(sessionId, "Retrying source connection", false);
    setDocked((current) => current.map((source) =>
      source.sessionId === sessionId
        ? { ...source, reloadRevision: source.reloadRevision + 1 }
        : source,
    ));
    setBridgeStates((current) => ({ ...current, [sessionId]: "connecting" }));
    setNotice({ tone: "info", text: "Reloading the tool and retrying its secure audio route…" });
  };

  const playTransport = async () => {
    try {
      const mixer = await wakeMixer();
      // Restored tones stay unstarted until an explicit gesture — transport play
      // is that gesture, so a reopened project never autoplays a tone on its own.
      for (const channel of mixer.getSnapshots()) {
        if (channel.kind === "tone" && channel.status === "waiting") mixer.startRestoredTone(channel.id);
      }
      mixer.setFilesPlaying(true);
      if (bridgeRef.current) setTransport(bridgeRef.current.playTransport());
      syncChannels();
    } catch {
      // wakeMixer reports the actionable error.
    }
  };

  const stopTransport = () => {
    mixerRef.current?.setFilesPlaying(false, true);
    if (bridgeRef.current) setTransport(bridgeRef.current.stopTransport());
    else setTransport((current) => ({ ...current, playing: false }));
    syncChannels();
  };

  const changeTempo = (value: number) => {
    const snapshot = bridgeRef.current?.setTransportBpm(value) ?? { ...transport, bpm: value };
    setTransport(snapshot);
    try { localStorage.setItem("mixboy-tempo-v1", String(snapshot.bpm)); } catch { /* optional */ }
  };

  const toggleFxInput = (sessionId: string, channelId: string, selected: boolean) => {
    setFxInputs((current) => {
      const previous = current[sessionId] ?? [];
      const nextSelection = selected
        ? [...new Set([...previous, channelId])]
        : previous.filter((id) => id !== channelId);
      const applied = bridgeRef.current?.setFxInsertSources(sessionId, nextSelection) ?? nextSelection;
      return { ...current, [sessionId]: applied };
    });
    touch("fx");
    syncChannels();
  };

  const updateChannel = (channelId: string, patch: Partial<ChannelSettings>) => {
    const mixer = mixerRef.current;
    if (!mixer) return;
    const snapshot = mixer.updateChannel(channelId, patch);
    persistSettings(snapshot);
    touch("settings");
    syncChannels();
  };

  const removeChannel = (channel: ChannelSnapshot) => {
    if (channel.kind === "suite") {
      const sessionId = sessionIdForSuiteChannel(channel.id);
      if (sessionId) removeDocked(sessionId);
      return;
    }
    mixerRef.current?.removeChannel(channel.id);
    pruneFxInputSelections(channel.id);
    setReconnects((current) => {
      if (!(channel.id in current)) return current;
      const next = { ...current };
      delete next[channel.id];
      return next;
    });
    touch("remove-source");
    syncChannels();
  };

  const toggleFile = (channelId: string) => {
    const mixer = mixerRef.current;
    if (!mixer) return;
    mixer.toggleFile(channelId);
    syncChannels();
  };

  const toggleFileLoop = (channelId: string, loop: boolean) => {
    const mixer = mixerRef.current;
    if (!mixer) return;
    mixer.setFileLoop(channelId, loop);
    touch("settings");
    syncChannels();
  };

  const changeMaster = (db: number) => {
    const mixer = mixerRef.current;
    if (!mixer) return;
    setMasterDb(mixer.setMasterDb(db));
    touch("master");
  };

  const toggleDim = () => {
    const mixer = mixerRef.current;
    if (!mixer) return;
    setDimmed(mixer.setDimmed(!mixer.isDimmed()));
  };

  const selectMasterInsert = (sessionId: string | null) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const result = bridge.setMasterInsert(sessionId);
    if (!result.ok) {
      setNotice({ tone: "error", text: result.reason ?? "That source cannot be the master insert." });
      return;
    }
    touch("master");
  };

  const retryMasterInsert = () => {
    const bridge = bridgeRef.current;
    const sessionId = masterInsert.sessionId;
    if (!bridge || !sessionId) return;
    // Re-select directly (a failed open already cleared the graph). We must NOT
    // route through setMasterInsert(null) first: that resets the performer's
    // parked bypass preference, which a failure deliberately keeps so Retry
    // restores their last dry/wet choice.
    const result = bridge.setMasterInsert(sessionId);
    if (!result.ok) setNotice({ tone: "error", text: result.reason ?? "Could not retry the master insert." });
  };

  const toggleMasterInsertBypass = () => {
    bridgeRef.current?.setMasterInsertBypass(masterInsert.state !== "bypassed");
  };

  const focusFxBoy = (sessionId: string) => {
    if (!docked.some((source) => source.sessionId === sessionId)) return;
    setActiveDock(sessionId);
    setDockOpen(true);
  };

  const triggerDownload = (blob: Blob, filename: string) => {
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = filename;
    link.rel = "noopener";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
  };

  const togglePrintBus = (key: string, selected: boolean) => {
    setPrintSelection((current) => {
      const next = new Set(current);
      if (selected) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const disposePrinter = () => {
    printerRef.current?.dispose();
    printerRef.current = null;
    printBusesRef.current = [];
    setPrinting(false);
    setPrintPreparing(false);
    setPrintProgress(null);
  };

  const deliverPrint = async (result: PrintResult) => {
    if (!result.files.length) return;
    const timestamp = new Date().toISOString();
    if (result.files.length === 1) {
      const bus = printBusesRef.current[0] ?? { key: "master", label: "Master", isMaster: true };
      triggerDownload(new Blob([result.files[0]!.buffer], { type: "audio/wav" }), singleDownloadName(bus, timestamp));
    } else {
      const zip = await buildPrintZip(result.files);
      triggerDownload(zip, zipDownloadName(timestamp));
    }
  };

  const startPrint = async () => {
    if (printingRef.current) return;
    const selection = new Set(printSelection);
    const buses: PrintBus[] = [];
    if (selection.has("master")) buses.push({ key: "master", label: "Master", isMaster: true });
    for (const channel of channels) {
      if (selection.has(channel.id)) buses.push({ key: channel.id, label: channel.name, isMaster: false });
    }
    if (!buses.length) {
      setNotice({ tone: "error", text: "Choose the master or at least one channel to print." });
      return;
    }
    try {
      const mixer = await wakeMixer();
      const printer = new PrintRecorder(mixer, {
        onProgress: setPrintProgress,
        onError: (message) => {
          setNotice({ tone: "error", text: message });
          disposePrinter();
        },
        onLimit: (message) => {
          setNotice({ tone: "info", text: message });
          void stopPrint();
        },
      });
      printerRef.current = printer;
      printBusesRef.current = buses;
      setPrintProgress(null);
      await printer.start(buses);
      setPrinting(true);
    } catch (caught) {
      disposePrinter();
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not start the print." });
    }
  };

  const stopPrint = async () => {
    const printer = printerRef.current;
    if (!printer || !printingRef.current) return;
    printingRef.current = false;
    setPrinting(false);
    setPrintPreparing(true);
    try {
      const result = await printer.stop();
      await deliverPrint(result);
      const label = result.files.length === 1 ? "1 WAV" : `${result.files.length} WAV files`;
      setNotice({ tone: "success", text: `Printed ${label} — 24-bit PCM, ${result.sampleRate} Hz. Saved locally.` });
      setPrintOpen(false);
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not finish the print." });
    } finally {
      disposePrinter();
    }
  };

  const cancelPrint = () => {
    printingRef.current = false;
    disposePrinter();
  };

  const openPrint = () => {
    if (printing) {
      setPrintOpen(true);
      return;
    }
    setPrintProgress(null);
    setPrintOpen(true);
  };

  const closePrintPanel = () => {
    // Never orphan a running take: keep it going, just hide the panel.
    setPrintOpen(false);
  };

  const changeOutput = async (deviceId: string) => {
    try {
      const mixer = await wakeMixer();
      await mixer.setOutputSink(deviceId);
      setOutputId(deviceId);
      setNotice({ tone: "success", text: "Monitor output changed." });
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not change monitor output." });
    }
  };

  const chooseOutput = async () => {
    const mediaDevices = navigator.mediaDevices as MediaDevices & {
      selectAudioOutput?: () => Promise<MediaDeviceInfo>;
    };
    if (!mediaDevices.selectAudioOutput) return;
    try {
      const selected = await mediaDevices.selectAudioOutput();
      const mixer = await wakeMixer();
      await mixer.setOutputSink(selected.deviceId);
      setOutputs((current) => [
        ...current.filter((device) => device.deviceId !== selected.deviceId),
        selected,
      ]);
      setOutputId(selected.deviceId);
      setNotice({ tone: "success", text: `${selected.label || "Monitor output"} selected.` });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "NotAllowedError") return;
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not choose a monitor output." });
    }
  };

  const saveProject = useCallback(async () => {
    const mixer = mixerRef.current;
    if (savingRef.current || loadingRef.current) return;
    if (!mixer || !mixer.getSnapshots().length) {
      setNotice({ tone: "error", text: "Add at least one source before saving a project." });
      return;
    }
    savingRef.current = true;
    setProjectBusy("save");
    try {
      const name = sanitizeProjectName(projectName);
      const savedAt = new Date().toISOString();
      const createdAt = projectCreatedAtRef.current ?? savedAt;
      const input = captureProjectInput(mixer, {
        name,
        createdAt,
        savedAt,
        docked: buildDockedManifest(docked, fxInputs),
        masterInsert: bridgeRef.current?.getMasterInsert() ?? null,
      });
      const blob = await buildProjectArchive(input);
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = projectDownloadName(name);
      link.rel = "noopener";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
      projectCreatedAtRef.current = createdAt;
      if (name !== projectName) setProjectName(name);
      setDirty(false);
      setNotice({ tone: "success", text: `Saved “${name}” — a portable .mixboy file with your sources and settings.` });
    } catch (caught) {
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not save the project." });
    } finally {
      savingRef.current = false;
      setProjectBusy(null);
    }
  }, [docked, fxInputs, projectName]);

  const rebuildFromProject = useCallback((project: PreparedProject<AudioBuffer>) => {
    // Preflight already read, validated, and decoded everything, so it is finally
    // safe to tear the live graph down and rebuild once, in saved strip order.
    const oldBridge = bridgeRef.current;
    const oldMixer = mixerRef.current;
    bridgeRef.current = null;
    mixerRef.current = null;
    oldBridge?.destroy();
    void oldMixer?.close();

    const mixer = instantiateEngine();
    for (const strip of project.strips) {
      const source = strip.source;
      if (source.kind === "file") {
        mixer.restoreFileChannel(
          strip.id,
          strip.settings,
          {
            filename: source.filename,
            mime: source.mime,
            loop: source.loop,
            playheadSeconds: source.playheadSeconds,
            bytes: source.bytes.slice().buffer as ArrayBuffer,
          },
          source.audio,
        );
      } else if (source.kind === "tone") {
        mixer.restoreToneChannel(strip.id, strip.settings, source.frequency);
      } else if (source.kind === "device") {
        mixer.restoreWaitingChannel(strip.id, "device", strip.settings, "Saved input · reconnect to bring it back");
      } else if (source.kind === "computer") {
        mixer.restoreWaitingChannel(strip.id, "computer", strip.settings, "Saved computer/tab capture · re-share to bring it back");
      } else {
        // A docked Boy source: pre-create the placeholder at its stable id so the
        // remounted iframe's session reuses this strip's position and settings.
        mixer.restoreWaitingChannel(strip.id, "suite", strip.settings, "Re-dock the Boy tool to restore its audio");
      }
    }
    mixer.setMasterDb(project.master.faderDb);

    const nextDocked: DockedSource[] = [];
    for (const entry of project.docked) {
      const config = configForSource(entry.sourceId);
      if (!config) continue;
      nextDocked.push({
        config,
        sessionId: entry.sessionId,
        instanceNumber: entry.instanceNumber,
        name: entry.name,
        reloadRevision: 0,
      });
    }

    setMasterDb(project.master.faderDb);
    setDocked(nextDocked);
    setFxInputs(fxInputsFromDocked(project.docked));
    // Arm the master-insert reconnect intent: it stays disconnected (dry master,
    // no processed audio claimed) until the exact FxBoy session redocks.
    setMasterInsert({ sessionId: null, state: "off" });
    // instantiateEngine() re-created the bridge on bridgeRef; TS cannot see that
    // reassignment through the earlier null, so read it back with its real type.
    (bridgeRef.current as SuiteBridgeReceiver | null)?.restoreMasterInsert(
      project.master.insert?.sessionId ?? null,
    );
    setReconnects(reconnectPlaceholders(project.strips));
    setReconnecting([]);
    setBridgeStates({});
    setMidiActivity({ A: 0, B: 0, C: 0, D: 0 });
    setDimmed(false);
    setControlLock(null);
    setActiveDock(nextDocked[0]?.sessionId ?? null);
    setDockOpen(nextDocked.length > 0);
    setDockExpanded(false);
    setMeters({});
    setChannels(mixer.getSnapshots());
  }, [instantiateEngine]);

  const loadProjectFile = useCallback(async (file: File) => {
    if (loadingRef.current || savingRef.current) return;
    const hasContent = (mixerRef.current?.getSnapshots().length ?? 0) > 0 || docked.length > 0;
    if ((hasContent || dirty) &&
      !window.confirm(
        `Load “${file.name}”? Your current mix, dock, and routing will be replaced.${dirty ? " Unsaved changes will be lost." : ""}`,
      )
    ) return;
    if (printingRef.current) {
      if (!window.confirm("A print is running. Stop and discard the take to load a project?")) return;
      cancelPrint();
      setPrintOpen(false);
    }
    loadingRef.current = true;
    setProjectBusy("load");
    try {
      const buffer = await file.arrayBuffer();
      // Decode with the current context (non-destructive; touches no channels) so a
      // preflight failure leaves the live mixer, dock, routing, and monitor intact.
      const decodeContext = (mixerRef.current ?? ensureMixer()).context;
      const project = await readProjectArchive<AudioBuffer>(buffer, {
        decodeAudio: (bytes) => decodeContext.decodeAudioData(bytes),
      });
      const name = sanitizeProjectName(project.name);
      rebuildFromProject(project);
      projectCreatedAtRef.current = project.createdAt;
      setProjectName(name);
      setDirty(false);
      const pending = project.warnings.length;
      setNotice({
        tone: "success",
        text: `Loaded “${name}”.${pending
          ? ` ${pending} live or tool source${pending === 1 ? "" : "s"} need a reconnect gesture. Boy tools reload fresh — their internal patch, document, and audio-enable state are tool-owned.`
          : ""}`,
      });
    } catch (caught) {
      const message = caught instanceof ProjectFormatError || caught instanceof Error
        ? caught.message
        : "Could not open that project file.";
      setNotice({ tone: "error", text: `Load canceled — your current mix is untouched. ${message}` });
    } finally {
      loadingRef.current = false;
      setProjectBusy(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docked.length, dirty, ensureMixer, rebuildFromProject]);

  const openProjectPicker = useCallback(() => {
    if (savingRef.current || loadingRef.current) return;
    projectFileInputRef.current?.click();
  }, []);

  const onProjectFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // allow re-selecting the same file later
    if (file) void loadProjectFile(file);
  }, [loadProjectFile]);

  const reconnectStrip = useCallback(async (channelId: string) => {
    const info = reconnects[channelId];
    const mixer = mixerRef.current;
    if (!info || !mixer || reconnecting.includes(channelId)) return;
    setReconnecting((current) => [...current, channelId]);
    try {
      await mixer.resume();
      setMixerState(mixer.context.state as MixerState);
      let stream: MediaStream;
      if (info.kind === "computer") {
        const constraints = navigator.mediaDevices.getSupportedConstraints() as MediaTrackSupportedConstraints & {
          suppressLocalAudioPlayback?: boolean;
        };
        const audio: MediaTrackConstraints & { suppressLocalAudioPlayback?: boolean } = {};
        if (constraints.suppressLocalAudioPlayback) audio.suppressLocalAudioPlayback = true;
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio,
          systemAudio: "include",
          selfBrowserSurface: "exclude",
          surfaceSwitching: "include",
        } as DisplayMediaStreamOptions);
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: info.deviceId ? { ideal: info.deviceId } : undefined,
            echoCancellation: { ideal: false },
            noiseSuppression: { ideal: false },
            autoGainControl: { ideal: false },
          },
        });
      }
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error(info.kind === "computer"
          ? "That shared surface did not include audio. Choose a tab with “Share tab audio.”"
          : "That input provided no audio track.");
      }
      // The graph may have been replaced (or the strip removed) while the picker
      // was open; if so, drop the fresh stream instead of grafting it onto nothing.
      if (mixerRef.current !== mixer || !mixer.getChannel(channelId)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      mixer.attachStream(
        channelId,
        stream,
        info.kind === "computer" ? "Reconnected computer/tab capture" : "Reconnected input · processing off",
      );
      setReconnects((current) => {
        const next = { ...current };
        delete next[channelId];
        return next;
      });
      setNotice({ tone: "success", text: `“${info.label}” reconnected.` });
      syncChannels();
      void refreshDevices().catch(() => undefined);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "NotAllowedError") {
        setNotice({ tone: "info", text: "Reconnect canceled — the saved strip is unchanged." });
        return; // nondestructive: placeholder stays truthful
      }
      setNotice({ tone: "error", text: caught instanceof Error ? caught.message : "Could not reconnect that source." });
    } finally {
      setReconnecting((current) => current.filter((id) => id !== channelId));
    }
  }, [reconnects, reconnecting, syncChannels, refreshDevices]);

  const dropFiles = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const audioFiles = Array.from(event.dataTransfer.files).filter((file) => file.type.startsWith("audio/") || /\.(wav|mp3|m4a|flac|aiff?|ogg)$/i.test(file.name));
    if (audioFiles.length) void addFiles(audioFiles);
  };

  const printClock = useMemo(() => {
    const seconds = Math.floor(printProgress?.seconds ?? 0);
    return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }, [printProgress?.seconds]);

  const outputSupported = mixerRef.current?.supportsOutputSelection() ?? false;
  const outputPickerSupported = Boolean(navigator.mediaDevices && "selectAudioOutput" in navigator.mediaDevices);
  const statusCopy = mixerState === "running" ? "AUDIO ONLINE" : mixerState === "off" ? "CONSOLE IDLE" : "AUDIO PAUSED";

  return (
    <main className={`mixboy-app ${dockOpen ? "dock-visible" : ""}`} onDragOver={(event) => event.preventDefault()} onDrop={dropFiles}>
      <header className="console-header">
        <a className="brand" href="/" aria-label="MixBoy home">
          <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
          <span><b>MIX</b><em>BOY</em><small>BROWSER MIX BUS</small></span>
        </a>
        <div className="header-status">
          <span className={`power-lamp ${mixerState === "running" ? "on" : ""}`} />
          <div><b>{statusCopy}</b><small>{channels.length ? `${channels.length} ${channels.length === 1 ? "SOURCE" : "SOURCES"}` : "NO SIGNAL"}</small></div>
        </div>
        <div className="privacy-plate"><i>LOCAL</i><span>Audio stays on this computer</span></div>
        <div className="header-tools">
          {channels.length > 0 && <span className={`wake-badge ${wakeLocked ? "on" : ""}`} title="Screen Wake Lock keeps the console visible; AudioWorklet/native Web Audio handle live processing.">KEEP AWAKE {wakeLocked ? "ON" : "AUTO"}</span>}
          {printing && (
            <button
              className="record-clock"
              onClick={openPrint}
              aria-label="Open the running print panel"
            >
              <i />PRINT {printClock}
            </button>
          )}
          {mixerState !== "off" && mixerState !== "running" && <button className="resume-button" onClick={() => void wakeMixer()}>RESUME AUDIO</button>}
          <button className="add-source-header" onClick={() => setSourceOpen(true)}><span>＋</span> ADD SOURCE</button>
        </div>
      </header>

      <section className="transport-bar" aria-label="Global transport">
        <span className={`transport-status ${transport.playing ? "playing" : ""}`} aria-live="polite">
          <i />{transport.playing ? "RUNNING" : "STOPPED"}
        </span>
        <button className="transport-play" onClick={() => void playTransport()} disabled={transport.playing} aria-label="Play global transport">▶ PLAY</button>
        <button className="transport-stop" onClick={stopTransport} disabled={!transport.playing} aria-label="Stop global transport">■ STOP</button>
        <label className="tempo-control">
          <span>TEMPO</span>
          <input
            type="number"
            inputMode="decimal"
            min={MIN_TRANSPORT_BPM}
            max={MAX_TRANSPORT_BPM}
            step={0.1}
            value={transport.bpm}
            onChange={(event) => changeTempo(Number(event.target.value))}
            aria-label="Global tempo in beats per minute"
          />
          <b>BPM</b>
        </label>
        <span className="transport-sync">FILE DECKS · SUBSCRIBED BOY TOOLS · 24 PPQN MIDI CLOCK</span>
        {controlLock && (
          <button className="transport-lock" onClick={() => setControlLock(null)} aria-label="Unlock keyboard performance input">
            ⌨ {docked.find((source) => source.sessionId === controlLock)?.name ?? "SOURCE"} · ESC TO UNLOCK
          </button>
        )}
      </section>

      <section className="project-bar" aria-label="Project">
        <span className="project-eyebrow">
          <i className={`project-dot ${dirty ? "dirty" : ""}`} aria-hidden="true" />PROJECT
        </span>
        <input
          className="project-name-input"
          value={projectName}
          maxLength={120}
          aria-label="Project name"
          placeholder="Untitled mix"
          onChange={(event) => { setProjectName(event.target.value); touch("name"); }}
        />
        <button
          className="project-save"
          onClick={() => void saveProject()}
          disabled={projectBusy !== null || !channels.length}
          aria-busy={projectBusy === "save"}
        >
          {projectBusy === "save" ? "SAVING…" : "SAVE PROJECT"}
        </button>
        <button
          className="project-load"
          onClick={openProjectPicker}
          disabled={projectBusy !== null || printing || printPreparing}
          aria-busy={projectBusy === "load"}
          title={printing || printPreparing ? "Finish or discard the print before loading a project." : undefined}
        >
          {projectBusy === "load" ? "LOADING…" : "LOAD PROJECT"}
        </button>
        <span className="project-state" aria-live="polite">{dirty ? "Unsaved changes" : "All changes saved"}</span>
        <span className="project-note">Portable .mixboy · nothing is uploaded</span>
        <input
          ref={projectFileInputRef}
          type="file"
          accept=".mixboy,application/zip,application/x-zip-compressed"
          onChange={onProjectFileChange}
          hidden
          aria-hidden="true"
          tabIndex={-1}
          data-testid="project-file-input"
        />
      </section>

      {notice && (
        <div className={`notice notice-${notice.tone}`} role="status">
          <i />{notice.text}<button onClick={() => setNotice(null)} aria-label="Dismiss message">×</button>
        </div>
      )}

      <div className="studio-layout">
        <section className="console" aria-label="MixBoy mixer">
          <div className="console-rail top-rail"><span>MB—08</span><b>STEREO MIXING CONSOLE</b><i>44.1 / 48 kHz AUTO</i></div>
          <div className="mixer-surface">
            {!channels.length ? (
              <section className="empty-console">
                <div className="empty-patch" aria-hidden="true">
                  <i /><i /><i /><i />
                  <span className="patch-cable cable-one" />
                  <span className="patch-cable cable-two" />
                </div>
                <div className="empty-controls" data-empty-state="source-actions">
                  <div className="empty-actions">
                    <button className="primary-action" onClick={() => setSourceOpen(true)}>＋ ADD FIRST SOURCE</button>
                    <button onClick={() => void addSuite(SUITE_SOURCES[0])}>DOCK CHOP BOY</button>
                  </div>
                  <ul><li><b>01</b> No uploads</li><li><b>02</b> Native audio-thread mixing</li><li><b>03</b> Foreground instrument dock</li></ul>
                </div>
              </section>
            ) : (
              <div className="strip-scroll" data-testid="mixer-strips">
                <div className="strip-bank">
                  {channels.map((channel, index) => {
                    const sessionId = sessionIdForSuiteChannel(channel.id);
                    const fxSource = sessionId
                      ? docked.find((source) => source.sessionId === sessionId && source.config.id === "fxboy")
                      : undefined;
                    const fxReturnIds = new Set(
                      docked
                        .filter((source) => source.config.id === "fxboy")
                        .map((source) => `suite:${source.sessionId}`),
                    );
                    const fxRouting = fxSource && sessionId ? {
                      sessionId,
                      sources: channels.filter((candidate) => !fxReturnIds.has(candidate.id)),
                      selected: fxInputs[sessionId] ?? [],
                      onToggle: (sourceId: string, selected: boolean) => toggleFxInput(sessionId, sourceId, selected),
                      masterInsert: masterInsert.sessionId === sessionId,
                    } : undefined;
                    const placeholder = reconnects[channel.id];
                    const reconnect = placeholder ? {
                      kind: placeholder.kind,
                      label: placeholder.label,
                      busy: reconnecting.includes(channel.id),
                      onReconnect: () => void reconnectStrip(channel.id),
                    } : undefined;
                    return (
                      <ChannelStrip
                        key={channel.id}
                        channel={channel}
                        index={index}
                        meter={meters[channel.id] ?? EMPTY_METER}
                        onUpdate={updateChannel}
                        onRemove={removeChannel}
                        onToggleFile={toggleFile}
                        onToggleLoop={toggleFileLoop}
                        {...(fxRouting ? { fxRouting } : {})}
                        {...(reconnect ? { reconnect } : {})}
                      />
                    );
                  })}
                  <button className="inline-add-strip" onClick={() => setSourceOpen(true)} aria-label="Add another source"><span>＋</span><b>PATCH<br />SOURCE</b></button>
                  <MasterStrip
                    meter={masterMeter}
                    masterDb={masterDb}
                    dimmed={dimmed}
                    printing={printing}
                    outputs={outputs}
                    outputId={outputId}
                    outputSupported={outputSupported}
                    outputPickerSupported={outputPickerSupported}
                    masterFx={{
                      state: masterInsert.state,
                      sessionId: masterInsert.sessionId,
                      reason: masterInsert.reason,
                      options: docked
                        .filter((source) => source.config.id === "fxboy")
                        .map((source) => ({
                          sessionId: source.sessionId,
                          label: source.name,
                          connected: bridgeStates[source.sessionId] === "connected",
                        })),
                    }}
                    onMaster={changeMaster}
                    onDim={toggleDim}
                    onPrint={openPrint}
                    onOutput={(id) => void changeOutput(id)}
                    onChooseOutput={() => void chooseOutput()}
                    onSelectMasterFx={selectMasterInsert}
                    onRetryMasterFx={retryMasterInsert}
                    onToggleMasterFxBypass={toggleMasterInsertBypass}
                    onOpenMasterFx={focusFxBoy}
                  />
                </div>
              </div>
            )}
          </div>
          <footer className="console-footer">
            <div><span className="footer-led" />MIX ENGINE <b>{mixerState.toUpperCase()}</b></div>
            <div className="footer-center">MIXBOY / ON-DEVICE SIGNAL PATH / REV 01</div>
            <div>{docked.length ? <button onClick={() => setDockOpen(!dockOpen)}>{dockOpen ? "HIDE" : "SHOW"} SOURCE DOCK ({docked.length})</button> : "DROP AUDIO FILES ANYWHERE"}</div>
          </footer>
        </section>

        <SourceDock
          sources={docked}
          activeSessionId={activeDock}
          open={dockOpen}
          expanded={dockExpanded}
          bridgeStates={bridgeStates}
          midiActivity={midiActivity}
          controlLock={controlLock}
          onActive={(id) => { setActiveDock(id); setDockOpen(true); }}
          onClosePanel={() => { setDockOpen(false); setDockExpanded(false); }}
          onToggleExpanded={() => setDockExpanded((current) => !current)}
          onReload={retryDocked}
          onRemove={removeDocked}
          onFrameReady={handleFrameReady}
          onControlLock={(sessionId) => {
            setControlLock(sessionId);
            const name = docked.find((source) => source.sessionId === sessionId)?.name;
            setNotice({ tone: "info", text: sessionId ? `Keyboard locked to ${name}. Escape always unlocks.` : "Keyboard performance lock released." });
          }}
        />
      </div>

      <SourceDrawer
        open={sourceOpen}
        inputs={inputs}
        scanning={scanning}
        onClose={() => setSourceOpen(false)}
        onScan={() => void scanInputs()}
        onDevice={(device) => void addDevice(device)}
        onComputer={() => void addComputerAudio()}
        onFile={(files) => void addFiles(files)}
        onTone={() => void addTone()}
        onSuite={(source) => void addSuite(source)}
      />

      <PrintPanel
        open={printOpen}
        channels={channels}
        selection={printSelection}
        printing={printing}
        preparing={printPreparing}
        progress={printProgress}
        onToggle={togglePrintBus}
        onStart={() => void startPrint()}
        onStop={() => void stopPrint()}
        onCancel={cancelPrint}
        onClose={closePrintPanel}
      />
    </main>
  );
}
