import { PcmSendLink, type PcmSendEvents, type PcmSendHandle } from "./pcm-send";

export type SourceKind = "device" | "computer" | "file" | "tone" | "suite";
export type SourceStatus = "live" | "waiting" | "muted" | "ended" | "error";

export interface ChannelSettings {
  name: string;
  trimDb: number;
  faderDb: number;
  pan: number;
  muted: boolean;
  solo: boolean;
}

export interface ChannelSnapshot extends ChannelSettings {
  id: string;
  kind: SourceKind;
  status: SourceStatus;
  detail?: string;
  playing?: boolean;
  loop?: boolean;
}

export interface MeterReading {
  peak: number;
  rms: number;
  clipped: boolean;
}

interface ChannelRuntime {
  snapshot: ChannelSnapshot;
  input: GainNode;
  trim: GainNode;
  panner: StereoPannerNode;
  fader: GainNode;
  gate: GainNode;
  analyser: AnalyserNode;
  meterBuffer: Float32Array<ArrayBuffer>;
  tracks: MediaStreamTrack[];
  streamNodes: MediaStreamAudioSourceNode[];
  pcmNodes: Map<string, AudioWorkletNode>;
  ownedTracks: Set<MediaStreamTrack>;
  // A restored tone keeps its frequency and gain node but leaves the oscillator
  // unstarted until a user gesture, so reopening a project never autoplays a tone.
  tone?: { oscillator: OscillatorNode | null; gain: GainNode; frequency: number };
  file?: {
    buffer: AudioBuffer;
    source: AudioBufferSourceNode | null;
    startedAt: number;
    offset: number;
    // The original decoded input bytes and their metadata are retained so a
    // project archive can store the source losslessly without re-encoding.
    bytes: ArrayBuffer;
    filename: string;
    mime: string;
  };
}

/**
 * Reconstructible deck metadata for a file channel — the original input bytes
 * plus everything a project archive needs — exposed without leaking AudioNodes.
 */
export interface FileSourceData {
  filename: string;
  mime: string;
  bytes: ArrayBuffer;
  loop: boolean;
  playheadSeconds: number;
}

interface AuxSendRuntime {
  bus: GainNode;
  links: Map<string, GainNode>;
  pcm: PcmSendLink | null;
}

export const MIN_FADER_DB = -60;
export const MAX_FADER_DB = 6;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function dbToGain(db: number): number {
  if (!Number.isFinite(db) || db <= MIN_FADER_DB) return 0;
  return 10 ** (db / 20);
}

export function gainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return MIN_FADER_DB;
  return clamp(20 * Math.log10(gain), MIN_FADER_DB, MAX_FADER_DB);
}

export function auxSendGain(sourceCount: number): number {
  return sourceCount > 0 ? 1 / Math.floor(sourceCount) : 0;
}

export function shouldChannelPass(
  channel: Pick<ChannelSettings, "muted" | "solo">,
  anySolo: boolean,
): boolean {
  return !channel.muted && (!anySolo || channel.solo);
}

export function sourceStatusFromTracks(
  tracks: ReadonlyArray<Pick<MediaStreamTrack, "muted" | "readyState">>,
): Extract<SourceStatus, "live" | "muted" | "ended"> {
  const active = tracks.filter((track) => track.readyState !== "ended");
  if (!active.length) return "ended";
  return active.every((track) => track.muted) ? "muted" : "live";
}

export function meterFromSamples(samples: Float32Array): MeterReading {
  let squareSum = 0;
  let peak = 0;
  for (const sample of samples) {
    const magnitude = Math.abs(sample);
    peak = Math.max(peak, magnitude);
    squareSum += sample * sample;
  }
  return {
    peak,
    rms: samples.length ? Math.sqrt(squareSum / samples.length) : 0,
    clipped: peak >= 0.985,
  };
}

function randomId(prefix: string): string {
  const suffix = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  return `${prefix}-${suffix}`;
}

function ramp(param: AudioParam, value: number, context: BaseAudioContext): void {
  const now = context.currentTime;
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, 0.012);
}

function disconnect(node: AudioNode | null | undefined): void {
  try {
    node?.disconnect();
  } catch {
    // Audio nodes are often already disconnected during track-ended cleanup.
  }
}

export class MixerEngine {
  readonly context: AudioContext;
  private readonly sum: GainNode;
  private readonly limiter: DynamicsCompressorNode;
  private readonly master: GainNode;
  private readonly masterDry: GainNode;
  private readonly masterInsertReturn: GainNode;
  private readonly masterGate: GainNode;
  private readonly masterAnalyser: AnalyserNode;
  private readonly masterMeterBuffer: Float32Array<ArrayBuffer>;
  private readonly channels = new Map<string, ChannelRuntime>();
  private readonly auxSends = new Map<string, AuxSendRuntime>();
  private masterDb = 0;
  private dimmed = false;
  private masterInsertChannelId: string | null = null;
  private masterInsertEngaged = false;
  private masterInsertSend: PcmSendLink | null = null;
  private pcmWorkletModule: Promise<void> | null = null;
  private pcmCaptureWorkletModule: Promise<void> | null = null;
  private recorderWorkletModule: Promise<void> | null = null;

  constructor(context = new AudioContext({ latencyHint: "interactive" })) {
    this.context = context;
    this.sum = context.createGain();
    this.limiter = context.createDynamicsCompressor();
    this.master = context.createGain();
    this.masterDry = context.createGain();
    this.masterInsertReturn = context.createGain();
    this.masterGate = context.createGain();
    this.masterAnalyser = context.createAnalyser();
    this.masterMeterBuffer = new Float32Array(512);

    this.limiter.threshold.value = -1;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.08;
    this.masterAnalyser.fftSize = 1024;
    this.masterAnalyser.smoothingTimeConstant = 0.72;
    // The master starts fully dry; a docked FxBoy master insert crossfades the
    // return in and the dry sum out (equal-time), so the paths never sum at unity.
    this.masterDry.gain.value = 1;
    this.masterInsertReturn.gain.value = 0;

    // sum → master fader → [master-insert crossfade] → safety limiter →
    // masterAnalyser. The dry path (masterDry) carries the summed master straight
    // to the limiter; a master-insert FxBoy taps `master` (post-fader,
    // pre-limiter), processes it, and returns it on masterInsertReturn. The
    // analyser is the canonical post-limiter, pre-DIM tap that metering and the
    // PRINT master tap read — so the printed/limited/DIMmed master reflects the
    // processed signal whenever the insert is engaged; the monitor path continues
    // through masterGate (DIM) to hardware.
    this.sum.connect(this.master);
    this.master.connect(this.masterDry).connect(this.limiter);
    this.masterInsertReturn.connect(this.limiter);
    this.limiter.connect(this.masterAnalyser);
    this.masterAnalyser.connect(this.masterGate).connect(context.destination);
  }

  async resume(): Promise<void> {
    if (this.context.state !== "running") await this.context.resume();
  }

  private makeChannel(
    kind: SourceKind,
    name: string,
    detail?: string,
    id = randomId(kind),
  ): ChannelRuntime {
    const input = this.context.createGain();
    const trim = this.context.createGain();
    const panner = this.context.createStereoPanner();
    const fader = this.context.createGain();
    const gate = this.context.createGain();
    const analyser = this.context.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.68;
    // The mute/solo gate precedes the fader so Fx sends can tap a gated,
    // pre-fader signal: source fader = dry level, Fx return fader = wet level.
    input.connect(trim).connect(panner).connect(gate).connect(fader).connect(analyser).connect(this.sum);
    const runtime: ChannelRuntime = {
      snapshot: {
        id,
        kind,
        name,
        detail,
        trimDb: 0,
        faderDb: 0,
        pan: 0,
        muted: false,
        solo: false,
        status: kind === "suite" ? "waiting" : "live",
      },
      input,
      trim,
      panner,
      fader,
      gate,
      analyser,
      meterBuffer: new Float32Array(256),
      tracks: [],
      streamNodes: [],
      pcmNodes: new Map(),
      ownedTracks: new Set(),
    };
    const anySolo = [...this.channels.values()].some(({ snapshot }) => snapshot.solo);
    runtime.gate.gain.value = shouldChannelPass(runtime.snapshot, anySolo) ? 1 : 0;
    this.channels.set(id, runtime);
    return runtime;
  }

  addStream(
    stream: MediaStream,
    options: {
      kind: Extract<SourceKind, "device" | "computer">;
      name: string;
      detail?: string;
      ownTracks?: boolean;
    },
  ): ChannelSnapshot {
    const runtime = this.makeChannel(options.kind, options.name, options.detail);
    const tracks = stream.getAudioTracks();
    if (!tracks.length) {
      this.removeChannel(runtime.snapshot.id);
      throw new Error("The selected source did not provide an audio track.");
    }
    for (const track of tracks) this.attachTrack(runtime.snapshot.id, track, options.ownTracks ?? true);
    if (options.ownTracks ?? true) {
      for (const track of stream.getTracks()) runtime.ownedTracks.add(track);
    }
    return { ...runtime.snapshot };
  }

  addSuiteChannel(id: string, name: string, detail: string): ChannelSnapshot {
    const existing = this.channels.get(id);
    if (existing) return { ...existing.snapshot };
    return { ...this.makeChannel("suite", name, detail, id).snapshot };
  }

  /**
   * Attach a freshly acquired stream to an existing device/computer channel —
   * the reconnect path for a restored placeholder. Order, id, and every mix
   * setting are preserved because the channel is reused, not recreated. All of
   * the stream's tracks (including a screen-capture video track) become owned so
   * removal stops them. Throws without mutating the channel if there is no audio.
   */
  attachStream(channelId: string, stream: MediaStream, detail?: string): ChannelSnapshot {
    const runtime = this.channels.get(channelId);
    if (!runtime) throw new Error(`Unknown mixer channel ${channelId}`);
    const tracks = stream.getAudioTracks();
    if (!tracks.length) throw new Error("The selected source did not provide an audio track.");
    for (const track of tracks) this.attachTrack(channelId, track, true);
    for (const track of stream.getTracks()) runtime.ownedTracks.add(track);
    if (detail !== undefined) runtime.snapshot.detail = detail;
    return { ...runtime.snapshot };
  }

  attachTrack(channelId: string, track: MediaStreamTrack, owned = false): void {
    const runtime = this.channels.get(channelId);
    if (!runtime) throw new Error(`Unknown mixer channel ${channelId}`);
    const existingIndex = runtime.tracks.findIndex((current) => current.id === track.id);
    if (existingIndex >= 0) {
      const existing = runtime.tracks[existingIndex];
      if (existing === track) return;
      disconnect(runtime.streamNodes[existingIndex]);
      runtime.tracks.splice(existingIndex, 1);
      runtime.streamNodes.splice(existingIndex, 1);
      if (runtime.ownedTracks.delete(existing)) existing.stop();
    }
    const stream = new MediaStream([track]);
    const source = this.context.createMediaStreamSource(stream);
    source.connect(runtime.input);
    runtime.tracks.push(track);
    runtime.streamNodes.push(source);
    if (owned) runtime.ownedTracks.add(track);
    runtime.snapshot.status = sourceStatusFromTracks(runtime.tracks);
    const syncStatus = () => {
      const current = this.channels.get(channelId);
      if (!current || !current.tracks.includes(track)) return;
      current.snapshot.status = sourceStatusFromTracks(current.tracks);
    };
    track.addEventListener("mute", syncStatus);
    track.addEventListener("unmute", syncStatus);
    track.addEventListener("ended", syncStatus);
  }

  async attachPcmStream(
    channelId: string,
    streamId: string,
    port: MessagePort,
    sourceSampleRate: number,
    onFailure?: (reason: string) => void,
    /**
     * Fired once when the return stays completely empty past the worklet's
     * starve window (a dead route, not transport jitter). Only the master insert
     * acts on it (fail open to the dry master); ordinary sources ignore it and
     * keep auto-resuming.
     */
    onStarved?: () => void,
  ): Promise<void> {
    const runtime = this.channels.get(channelId);
    if (!runtime) {
      port.close();
      throw new Error(`Unknown mixer channel ${channelId}`);
    }
    if (sourceSampleRate !== this.context.sampleRate) {
      port.close();
      throw new Error(
        `Lossless routing needs matching sample rates (${sourceSampleRate} Hz source, ${this.context.sampleRate} Hz mixer).`,
      );
    }
    this.detachPcmStream(channelId, streamId);
    this.pcmWorkletModule ??= this.context.audioWorklet.addModule("/mixboy-pcm-playback.worklet.js");
    await this.pcmWorkletModule;
    if (this.channels.get(channelId) !== runtime) {
      port.close();
      throw new Error("The mixer channel was removed while lossless audio was connecting.");
    }
    const node = new AudioWorkletNode(this.context, "mixboy-pcm-playback", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
    });
    // A master-insert session's processed return is diverted from its own strip
    // to the pre-limiter master-insert bus; every other return joins its strip.
    node.connect(channelId === this.masterInsertChannelId ? this.masterInsertReturn : runtime.input);
    runtime.pcmNodes.set(streamId, node);
    try {
      await new Promise<void>((resolve, reject) => {
        let ready = false;
        let failed = false;
        const timeout = window.setTimeout(
          () => {
            failed = true;
            reject(new Error("The lossless playback worklet did not start."));
          },
          2_000,
        );
        const fail = (reason: string) => {
          if (failed) return;
          failed = true;
          window.clearTimeout(timeout);
          if (ready) onFailure?.(reason);
          else reject(new Error(reason));
        };
        node.port.onmessage = (event) => {
          if (event.data?.type === "mixboy:pcm-sink-attached" && !failed) {
            ready = true;
            window.clearTimeout(timeout);
            resolve();
          } else if (event.data?.type === "mixboy:pcm-sink-failure") {
            fail(
              typeof event.data.reason === "string"
                ? event.data.reason
                : "The lossless playback worklet failed.",
            );
          } else if (event.data?.type === "mixboy:pcm-starved" && ready) {
            // A sustained-empty return only matters once it is live; report it so
            // the master insert can fail open rather than play silence.
            onStarved?.();
          }
        };
        node.onprocessorerror = () => fail("The lossless playback worklet failed.");
        node.port.postMessage({ type: "mixboy:pcm-attach-port", port }, [port]);
      });
    } catch (error) {
      this.detachPcmStream(channelId, streamId);
      throw error;
    }
  }

  detachPcmStream(channelId: string, streamId?: string): void {
    const runtime = this.channels.get(channelId);
    if (!runtime) return;
    const ids = streamId === undefined ? [...runtime.pcmNodes.keys()] : [streamId];
    for (const id of ids) {
      const node = runtime.pcmNodes.get(id);
      if (!node) continue;
      node.onprocessorerror = null;
      node.port.onmessage = null;
      node.port.postMessage({ type: "mixboy:pcm-close" });
      node.port.close();
      disconnect(node);
      runtime.pcmNodes.delete(id);
    }
  }

  addTone(frequency = 440): ChannelSnapshot {
    const runtime = this.makeChannel("tone", "Line check", `${frequency} Hz sine`);
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();
    oscillator.frequency.value = frequency;
    oscillator.type = "sine";
    gain.gain.value = 0.08;
    oscillator.connect(gain).connect(runtime.input);
    oscillator.start();
    runtime.tone = { oscillator, gain, frequency };
    return { ...runtime.snapshot };
  }

  async addFile(file: File): Promise<ChannelSnapshot> {
    const bytes = await file.arrayBuffer();
    const buffer = await this.context.decodeAudioData(bytes.slice(0));
    const runtime = this.makeChannel("file", file.name.replace(/\.[^.]+$/, ""), file.name);
    runtime.file = {
      buffer,
      source: null,
      startedAt: 0,
      offset: 0,
      bytes,
      filename: file.name,
      mime: file.type || "application/octet-stream",
    };
    runtime.snapshot.playing = false;
    runtime.snapshot.loop = false;
    return { ...runtime.snapshot };
  }

  toggleFile(channelId: string): ChannelSnapshot {
    const runtime = this.channels.get(channelId);
    const deck = runtime?.file;
    if (!runtime || !deck) throw new Error("That channel is not a file deck.");
    if (deck.source) {
      deck.offset = (deck.offset + this.context.currentTime - deck.startedAt) % deck.buffer.duration;
      deck.source.onended = null;
      deck.source.stop();
      disconnect(deck.source);
      deck.source = null;
      runtime.snapshot.playing = false;
      return { ...runtime.snapshot };
    }
    const source = this.context.createBufferSource();
    source.buffer = deck.buffer;
    source.loop = runtime.snapshot.loop ?? false;
    source.connect(runtime.input);
    source.onended = () => {
      if (deck.source !== source) return;
      deck.source = null;
      deck.offset = 0;
      runtime.snapshot.playing = false;
    };
    deck.startedAt = this.context.currentTime;
    deck.source = source;
    runtime.snapshot.playing = true;
    source.start(0, clamp(deck.offset, 0, Math.max(0, deck.buffer.duration - 0.001)));
    return { ...runtime.snapshot };
  }

  setFilesPlaying(playing: boolean, resetOnStop = false): ChannelSnapshot[] {
    const snapshots: ChannelSnapshot[] = [];
    for (const runtime of this.channels.values()) {
      const deck = runtime.file;
      if (!deck) continue;
      if (playing !== Boolean(deck.source)) this.toggleFile(runtime.snapshot.id);
      if (!playing && resetOnStop) deck.offset = 0;
      snapshots.push({ ...runtime.snapshot });
    }
    return snapshots;
  }

  setFileLoop(channelId: string, loop: boolean): ChannelSnapshot {
    const runtime = this.channels.get(channelId);
    if (!runtime?.file) throw new Error("That channel is not a file deck.");
    runtime.snapshot.loop = loop;
    if (runtime.file.source) runtime.file.source.loop = loop;
    return { ...runtime.snapshot };
  }

  getSnapshots(): ChannelSnapshot[] {
    return [...this.channels.values()].map(({ snapshot }) => ({ ...snapshot }));
  }

  getChannel(channelId: string): ChannelSnapshot | undefined {
    const snapshot = this.channels.get(channelId)?.snapshot;
    return snapshot ? { ...snapshot } : undefined;
  }

  private filePlayhead(deck: NonNullable<ChannelRuntime["file"]>): number {
    const duration = deck.buffer.duration;
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    const played = deck.source
      ? deck.offset + this.context.currentTime - deck.startedAt
      : deck.offset;
    return ((played % duration) + duration) % duration;
  }

  /** Original bytes plus reconstructible deck metadata for a file channel. */
  getFileSource(channelId: string): FileSourceData | undefined {
    const runtime = this.channels.get(channelId);
    const deck = runtime?.file;
    if (!runtime || !deck) return undefined;
    return {
      filename: deck.filename,
      mime: deck.mime,
      bytes: deck.bytes,
      loop: runtime.snapshot.loop ?? false,
      playheadSeconds: this.filePlayhead(deck),
    };
  }

  /** Oscillator frequency for a tone channel, live or restored-but-unstarted. */
  getToneFrequency(channelId: string): number | undefined {
    return this.channels.get(channelId)?.tone?.frequency;
  }

  private applyRestoredSettings(channelId: string, settings: ChannelSettings): void {
    this.updateChannel(channelId, {
      name: settings.name,
      trimDb: settings.trimDb,
      faderDb: settings.faderDb,
      pan: settings.pan,
      muted: settings.muted,
      solo: settings.solo,
    });
  }

  private claimRestoreId(channelId: string): void {
    if (this.channels.has(channelId)) {
      throw new Error(`A channel with id ${channelId} already exists.`);
    }
  }

  /**
   * Recreate a file channel at a stable id with its decoded buffer and original
   * bytes, paused at the saved playhead. It never autoplays; a later user gesture
   * resumes the context and starts the deck.
   */
  restoreFileChannel(
    channelId: string,
    settings: ChannelSettings,
    deck: Omit<FileSourceData, "bytes"> & { bytes: ArrayBuffer },
    buffer: AudioBuffer,
  ): ChannelSnapshot {
    this.claimRestoreId(channelId);
    const runtime = this.makeChannel("file", settings.name || deck.filename, deck.filename, channelId);
    const duration = Number.isFinite(buffer.duration) ? buffer.duration : 0;
    runtime.file = {
      buffer,
      source: null,
      startedAt: 0,
      offset: clamp(deck.playheadSeconds || 0, 0, Math.max(0, duration - 0.001)),
      bytes: deck.bytes,
      filename: deck.filename,
      mime: deck.mime,
    };
    runtime.snapshot.playing = false;
    runtime.snapshot.loop = Boolean(deck.loop);
    this.applyRestoredSettings(channelId, settings);
    return { ...runtime.snapshot };
  }

  /**
   * Recreate a tone channel at a stable id. The oscillator stays unstarted
   * (status "waiting") until {@link startRestoredTone} runs from a user gesture,
   * so reopening a project never autoplays a tone.
   */
  restoreToneChannel(
    channelId: string,
    settings: ChannelSettings,
    frequency: number,
    options: { start?: boolean } = {},
  ): ChannelSnapshot {
    this.claimRestoreId(channelId);
    const runtime = this.makeChannel("tone", settings.name || "Line check", `${frequency} Hz sine`, channelId);
    const gain = this.context.createGain();
    gain.gain.value = 0.08;
    gain.connect(runtime.input);
    runtime.tone = { oscillator: null, gain, frequency };
    runtime.snapshot.status = "waiting";
    if (options.start) this.startRestoredTone(channelId);
    this.applyRestoredSettings(channelId, settings);
    return { ...runtime.snapshot };
  }

  /** Start a restored tone's oscillator once a user gesture allows playback. */
  startRestoredTone(channelId: string): ChannelSnapshot {
    const runtime = this.channels.get(channelId);
    const tone = runtime?.tone;
    if (!runtime || !tone) throw new Error("That channel is not a tone.");
    if (!tone.oscillator) {
      const oscillator = this.context.createOscillator();
      oscillator.type = "sine";
      oscillator.frequency.value = tone.frequency;
      oscillator.connect(tone.gain);
      oscillator.start();
      tone.oscillator = oscillator;
    }
    runtime.snapshot.status = "live";
    return { ...runtime.snapshot };
  }

  /**
   * Recreate a disconnected placeholder for a device/computer/suite source at a
   * stable id and position. It carries its settings and waits for a later
   * {@link attachTrack} (or suite route) to supply a replacement stream without
   * losing order or mix settings.
   */
  restoreWaitingChannel(
    channelId: string,
    kind: Extract<SourceKind, "device" | "computer" | "suite">,
    settings: ChannelSettings,
    detail?: string,
  ): ChannelSnapshot {
    this.claimRestoreId(channelId);
    const runtime = this.makeChannel(kind, settings.name || kind, detail, channelId);
    runtime.snapshot.status = "waiting";
    this.applyRestoredSettings(channelId, settings);
    return { ...runtime.snapshot };
  }

  createAuxSend(sendId: string): void {
    if (this.auxSends.has(sendId)) return;
    const bus = this.context.createGain();
    bus.gain.value = 0;
    this.auxSends.set(sendId, { bus, links: new Map(), pcm: null });
  }

  setAuxSendSources(sendId: string, channelIds: readonly string[]): string[] {
    this.createAuxSend(sendId);
    const send = this.auxSends.get(sendId)!;
    const selected = [...new Set(channelIds)].filter((id) => this.channels.has(id));
    const selectedSet = new Set(selected);

    for (const [channelId, link] of [...send.links]) {
      if (selectedSet.has(channelId)) continue;
      send.links.delete(channelId);
      ramp(link.gain, 0, this.context);
      window.setTimeout(() => disconnect(link), 80);
    }
    for (const channelId of selected) {
      if (send.links.has(channelId)) continue;
      const channel = this.channels.get(channelId)!;
      const link = this.context.createGain();
      link.gain.value = 0;
      channel.gate.connect(link).connect(send.bus);
      send.links.set(channelId, link);
      ramp(link.gain, 1, this.context);
    }
    ramp(send.bus.gain, auxSendGain(selected.length), this.context);
    return selected;
  }

  getAuxSendSources(sendId: string): string[] {
    return [...(this.auxSends.get(sendId)?.links.keys() ?? [])];
  }

  async openAuxPcmSend(sendId: string, events: PcmSendEvents): Promise<PcmSendHandle> {
    this.createAuxSend(sendId);
    const send = this.auxSends.get(sendId)!;
    send.pcm?.close();
    const link = new PcmSendLink(
      this.context,
      send.bus,
      (url) => {
        this.pcmCaptureWorkletModule ??= this.context.audioWorklet.addModule(url);
        return this.pcmCaptureWorkletModule;
      },
      events,
    );
    send.pcm = link;
    try {
      return await link.open();
    } catch (error) {
      if (send.pcm === link) send.pcm = null;
      link.close();
      throw error;
    }
  }

  closeAuxSend(sendId: string): void {
    const send = this.auxSends.get(sendId);
    if (!send) return;
    send.pcm?.close();
    send.pcm = null;
  }

  removeAuxSend(sendId: string): void {
    const send = this.auxSends.get(sendId);
    if (!send) return;
    send.pcm?.close();
    for (const link of send.links.values()) disconnect(link);
    disconnect(send.bus);
    this.auxSends.delete(sendId);
  }

  updateChannel(channelId: string, patch: Partial<ChannelSettings>): ChannelSnapshot {
    const runtime = this.channels.get(channelId);
    if (!runtime) throw new Error(`Unknown mixer channel ${channelId}`);
    const next = runtime.snapshot;
    if (patch.name !== undefined) next.name = patch.name.slice(0, 48) || next.name;
    if (patch.trimDb !== undefined) next.trimDb = clamp(patch.trimDb, -18, 18);
    if (patch.faderDb !== undefined) next.faderDb = clamp(patch.faderDb, MIN_FADER_DB, MAX_FADER_DB);
    if (patch.pan !== undefined) next.pan = clamp(patch.pan, -1, 1);
    if (patch.muted !== undefined) next.muted = patch.muted;
    if (patch.solo !== undefined) next.solo = patch.solo;
    ramp(runtime.trim.gain, 10 ** (next.trimDb / 20), this.context);
    ramp(runtime.fader.gain, dbToGain(next.faderDb), this.context);
    ramp(runtime.panner.pan, next.pan, this.context);
    this.applyGates();
    return { ...next };
  }

  setChannelStatus(channelId: string, status: SourceStatus, detail?: string): void {
    const runtime = this.channels.get(channelId);
    if (!runtime) return;
    runtime.snapshot.status = status;
    if (detail !== undefined) runtime.snapshot.detail = detail;
  }

  private applyGates(): void {
    const anySolo = [...this.channels.values()].some(({ snapshot }) => snapshot.solo);
    for (const runtime of this.channels.values()) {
      ramp(runtime.gate.gain, shouldChannelPass(runtime.snapshot, anySolo) ? 1 : 0, this.context);
    }
  }

  getMeter(channelId: string): MeterReading {
    const runtime = this.channels.get(channelId);
    if (!runtime) return { peak: 0, rms: 0, clipped: false };
    runtime.analyser.getFloatTimeDomainData(runtime.meterBuffer);
    return meterFromSamples(runtime.meterBuffer);
  }

  getMasterMeter(): MeterReading {
    this.masterAnalyser.getFloatTimeDomainData(this.masterMeterBuffer);
    return meterFromSamples(this.masterMeterBuffer);
  }

  setMasterDb(db: number): number {
    this.masterDb = clamp(db, MIN_FADER_DB, MAX_FADER_DB);
    ramp(this.master.gain, dbToGain(this.masterDb), this.context);
    return this.masterDb;
  }

  getMasterDb(): number {
    return this.masterDb;
  }

  setDimmed(dimmed: boolean): boolean {
    this.dimmed = dimmed;
    ramp(this.masterGate.gain, dimmed ? 10 ** (-20 / 20) : 1, this.context);
    return dimmed;
  }

  isDimmed(): boolean {
    return this.dimmed;
  }

  // --- Master FX insert -----------------------------------------------------
  //
  // Exactly one docked FxBoy return may become a dedicated master insert. Its
  // processed return replaces the dry master before the safety limiter, master
  // meter, WAV/master print, DIM, and hardware output. This is NOT an aux send:
  // the source is the whole post-fader master bus, the return never rejoins the
  // strip sum, and a click-free crossfade keeps the master audible at all times.

  /** The suite channel whose FxBoy return is the active master insert, or null. */
  getMasterInsertChannel(): string | null {
    return this.masterInsertChannelId;
  }

  /** True once the processed return has been crossfaded in (wet), false on dry. */
  isMasterInsertEngaged(): boolean {
    return this.masterInsertEngaged;
  }

  /**
   * Designate (or clear) the suite channel whose lossless FxBoy return is the
   * master insert. The channel's processed return is diverted from its own strip
   * to the pre-limiter master-insert bus, and its strip is dropped from the master
   * sum so the insert can neither sum into — nor feed back through — the master it
   * is processing. Passing null (or a different id) first restores the previous
   * channel's return→strip and strip→sum wiring. This only re-routes the graph; it
   * never crossfades, so a caller moves the dry/wet balance separately (in silence
   * before engaging, see {@link engageMasterInsert}).
   */
  setMasterInsertChannel(channelId: string | null): void {
    if (this.masterInsertChannelId === channelId) return;
    const previous = this.masterInsertChannelId ? this.channels.get(this.masterInsertChannelId) : undefined;
    if (previous) {
      for (const node of previous.pcmNodes.values()) {
        disconnect(node);
        node.connect(previous.input);
      }
      previous.analyser.connect(this.sum);
    }
    this.masterInsertChannelId = channelId;
    const next = channelId ? this.channels.get(channelId) : undefined;
    if (channelId && next) {
      // Drop the return strip from the master sum before re-routing its return,
      // so the master bus this insert taps can never contain the insert's output.
      disconnect(next.analyser);
      for (const node of next.pcmNodes.values()) {
        disconnect(node);
        node.connect(this.masterInsertReturn);
      }
    }
  }

  /** Click-free move to the processed master (dry→wet). */
  engageMasterInsert(): void {
    ramp(this.masterDry.gain, 0, this.context);
    ramp(this.masterInsertReturn.gain, 1, this.context);
    this.masterInsertEngaged = true;
  }

  /**
   * Click-free fail-open to the dry master (wet→dry). Used on engage, and on
   * reject, timeout, route loss, tab teardown, panic, sample-rate mismatch, or
   * user removal. The master is never silenced — only the dry summed bus remains.
   */
  disengageMasterInsert(): void {
    ramp(this.masterDry.gain, 1, this.context);
    ramp(this.masterInsertReturn.gain, 0, this.context);
    this.masterInsertEngaged = false;
  }

  /**
   * Open the dedicated master-insert send: a lossless PCM capture of the
   * post-fader master bus (`this.master`) streamed to the chosen FxBoy. This is
   * distinct from the per-track aux sends — it taps the master, not a channel gate.
   */
  async openMasterInsertSend(events: PcmSendEvents): Promise<PcmSendHandle> {
    this.masterInsertSend?.close();
    const link = new PcmSendLink(
      this.context,
      this.master,
      (url) => {
        this.pcmCaptureWorkletModule ??= this.context.audioWorklet.addModule(url);
        return this.pcmCaptureWorkletModule;
      },
      events,
    );
    this.masterInsertSend = link;
    try {
      return await link.open();
    } catch (error) {
      if (this.masterInsertSend === link) this.masterInsertSend = null;
      link.close();
      throw error;
    }
  }

  /** Tear down the master-insert send port/worklet without touching the crossfade. */
  closeMasterInsertSend(): void {
    this.masterInsertSend?.close();
    this.masterInsertSend = null;
  }

  async setOutputSink(deviceId: string): Promise<void> {
    const selectable = this.context as AudioContext & {
      setSinkId?: (sinkId: string | { type: "none" }) => Promise<void>;
    };
    if (!selectable.setSinkId) throw new Error("This browser only supports the system output.");
    await selectable.setSinkId(deviceId);
  }

  supportsOutputSelection(): boolean {
    return "setSinkId" in this.context;
  }

  /** Load the dedicated PRINT recorder worklet module once, memoized. */
  ensureRecorderWorklet(): Promise<void> {
    this.recorderWorkletModule ??= this.context.audioWorklet.addModule("/mixboy-recorder.worklet.js");
    return this.recorderWorkletModule;
  }

  /**
   * Create a recorder-tap worklet node (2-channel input, 1-channel silent
   * output). The caller connects a tap source into it and its output into a
   * silent sink so it stays pulled without touching the monitor path.
   */
  createRecorderNode(batchFrames: number): AudioWorkletNode {
    return new AudioWorkletNode(this.context, "mixboy-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
      processorOptions: { batchFrames },
    });
  }

  /**
   * The master PRINT tap: post-master-fader, post-safety-limiter, and pre-DIM /
   * pre-monitor. This is the same node metering reads, before {@link masterGate}.
   */
  getMasterTapNode(): AudioNode {
    return this.masterAnalyser;
  }

  /**
   * A strip's PRINT tap: its fader output, which is post-trim, post-pan, post
   * mute/solo gate, and post-fader — and pre-master/limiter (it feeds the sum).
   */
  getChannelTapNode(channelId: string): AudioNode | undefined {
    return this.channels.get(channelId)?.fader;
  }

  removeChannel(channelId: string): void {
    const runtime = this.channels.get(channelId);
    if (!runtime) return;
    // Removing the active master-insert return fails the master open: crossfade
    // back to the dry sum, drop the send, and forget the designation. The strip is
    // torn down below, so we skip setMasterInsertChannel's rewiring.
    if (channelId === this.masterInsertChannelId) {
      this.disengageMasterInsert();
      this.closeMasterInsertSend();
      this.masterInsertChannelId = null;
    }
    for (const [sendId, send] of this.auxSends) {
      if (!send.links.has(channelId)) continue;
      this.setAuxSendSources(sendId, [...send.links.keys()].filter((id) => id !== channelId));
    }
    if (runtime.file?.source) {
      runtime.file.source.onended = null;
      try {
        runtime.file.source.stop();
      } catch {
        // Already ended.
      }
    }
    if (runtime.tone?.oscillator) {
      try {
        runtime.tone.oscillator.stop();
      } catch {
        // Already stopped.
      }
    }
    for (const track of runtime.ownedTracks) track.stop();
    for (const node of runtime.streamNodes) disconnect(node);
    this.detachPcmStream(channelId);
    for (const node of [runtime.input, runtime.trim, runtime.panner, runtime.fader, runtime.gate, runtime.analyser]) {
      disconnect(node);
    }
    this.channels.delete(channelId);
    this.applyGates();
  }

  async close(): Promise<void> {
    this.closeMasterInsertSend();
    for (const sendId of [...this.auxSends.keys()]) this.removeAuxSend(sendId);
    for (const channelId of [...this.channels.keys()]) this.removeChannel(channelId);
    if (this.context.state !== "closed") await this.context.close();
  }
}
