import type { MixerEngine } from "./mixer";
import { preferStudioOpus } from "./opus";
import {
  MIXBOY_PCM_TRANSPORT,
  isPcmStreamDescription,
  validPcmStreamId,
  type PcmStreamDescription,
} from "./pcm";
import { MixBoyMidiBroker } from "../midi/broker";
import {
  MIXBOY_MIDI_BUSES,
  MIXBOY_MIDI_TRANSPORT,
  parseMidiDirections,
  type MixBoyMidiBus,
  type MixBoyMidiDirection,
} from "../midi/protocol";
import { MixBoyTransport, type MixBoyTransportSnapshot } from "../midi/transport";

export const MIXBOY_PROTOCOL = "mixboy-audio-v1" as const;
export const MIXBOY_INSERT_PROTOCOL = "mixboy-insert-v1" as const;
export const MIXBOY_CONTROL_PROTOCOL = "mixboy-control-v1" as const;

/**
 * Bounded handshake settle before the master insert's dry→processed crossfade.
 * Once FxBoy accepts the master-bus send, the master content still needs a couple
 * of transport prebuffer quanta plus FxBoy's processing latency to reach the
 * return, so a short fixed wait keeps the crossfade from engaging onto silence.
 */
const MASTER_ENGAGE_SETTLE_MS = 90;

/**
 * How long to wait for FxBoy's `insert-ready` after the master-bus send is posted.
 * FxBoy accepts the transferred port, spins up its playback worklet, and replies;
 * if it never does (crash after accept, or a wedged effect graph) the insert would
 * otherwise sit in "engaging" forever with the master-bus capture running. On
 * expiry it fails open to the dry master with a Retry.
 */
const MASTER_HANDSHAKE_TIMEOUT_MS = 4000;

export type SuiteSourceId = "chopboy" | "kitboy" | "timbral" | "chordboy" | "fxboy";

export interface MixBoyControlInputMessage {
  protocol: typeof MIXBOY_CONTROL_PROTOCOL;
  type: "mixboy:control-input";
  sessionId: string;
  sourceId: SuiteSourceId;
  event: "keydown" | "keyup" | "release";
  key?: string;
  code?: string;
  repeat?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export interface SuiteSourceConfig {
  id: SuiteSourceId;
  name: string;
  shortName: string;
  description: string;
  color: string;
  url: string;
  origins: readonly string[];
}

export const SUITE_SOURCES: readonly SuiteSourceConfig[] = [
  {
    id: "chopboy",
    name: "Chop Boy",
    shortName: "CHOP",
    description: "Slicer, pads, sequencer",
    color: "#ef6b49",
    url: "https://chop.boy.dev/",
    origins: [
      "https://chop.boy.dev",

      "http://localhost:5175",
      "http://127.0.0.1:5175",
    ],
  },
  {
    id: "kitboy",
    name: "Kit",
    shortName: "KIT",
    description: "Drum kits and playable pads",
    color: "#ffcf45",
    url: "https://kit.boy.dev/",
    origins: [
      "https://kit.boy.dev",

      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ],
  },
  {
    id: "timbral",
    name: "Timbral",
    shortName: "TIMBRAL",
    description: "Multitimbral sampler",
    color: "#e0a53a",
    url: "https://timbral.boy.dev/",
    origins: [
      "https://timbral.boy.dev",
      "https://timbral.chordboy.com",
      "http://localhost:5176",
      "http://127.0.0.1:5176",
    ],
  },
  {
    id: "chordboy",
    name: "Chordboy",
    shortName: "CHORD",
    description: "Harmony and synth engine",
    color: "#76aa8f",
    url: "https://chord.boy.dev/",
    origins: [
      "https://chord.boy.dev",
      "https://chordboy.com",
      "http://localhost:4000",
      "http://127.0.0.1:4000",
    ],
  },
  {
    id: "fxboy",
    name: "FxBoy",
    shortName: "FX",
    description: "Modular effects and signal observatory",
    color: "#8dffe5",
    url: "https://fx.boy.dev/",
    origins: [
      "https://fx.boy.dev",

      "http://localhost:5178",
      "http://127.0.0.1:5178",
    ],
  },
] as const;

interface ProtocolBase {
  protocol: typeof MIXBOY_PROTOCOL;
  sessionId: string;
  sourceId?: SuiteSourceId;
}

interface OfferMessage extends ProtocolBase {
  type: "mixboy:offer";
  sourceId: SuiteSourceId;
  sourceName: string;
  description: RTCSessionDescriptionInit;
}

interface IceMessage extends ProtocolBase {
  type: "mixboy:ice";
  sourceId: SuiteSourceId;
  candidate: RTCIceCandidateInit | null;
}

interface DisconnectMessage extends ProtocolBase {
  type: "mixboy:disconnect";
  sourceId: SuiteSourceId;
  reason?: string;
}

interface PcmOpenMessage extends ProtocolBase, PcmStreamDescription {
  type: "mixboy:pcm-open";
  sourceId: SuiteSourceId;
}

interface PcmCloseMessage extends ProtocolBase {
  type: "mixboy:pcm-close";
  sourceId: SuiteSourceId;
  transport: typeof MIXBOY_PCM_TRANSPORT;
  streamId: string;
}

interface MidiOpenMessage extends ProtocolBase {
  type: "mixboy:midi-open";
  sourceId: SuiteSourceId;
  transport: typeof MIXBOY_MIDI_TRANSPORT;
  directions: MixBoyMidiDirection[];
}

interface InsertControlMessage {
  protocol: typeof MIXBOY_INSERT_PROTOCOL;
  type: "mixboy:insert-ready" | "mixboy:insert-reject" | "mixboy:insert-close";
  sessionId: string;
  sourceId: "fxboy";
  transport: typeof MIXBOY_PCM_TRANSPORT;
  streamId: string;
  reason?: string;
}

type SourceMessage =
  | OfferMessage
  | IceMessage
  | DisconnectMessage
  | PcmOpenMessage
  | PcmCloseMessage
  | MidiOpenMessage
  | InsertControlMessage;

/** The bus an FxBoy insert processes: ordinary per-track sends, or the master bus. */
export type InsertBus = "track" | "master";

interface BridgeSession {
  sessionId: string;
  config: SuiteSourceConfig;
  channelId: string;
  origin: string;
  target: Window;
  peer: RTCPeerConnection | null;
  pendingCandidates: (RTCIceCandidateInit | null)[];
  connectTimer: number | null;
  connectTimeout: number | null;
  connected: boolean;
  transport: "pcm" | "webrtc" | null;
  pcmStreams: Set<string>;
  pcmPending: Set<string>;
  insertStreamId: string | null;
  insertReturnStreamId: string | null;
  /** "track" for ordinary per-track inserts; "master" while this is the master insert. */
  insertBus: InsertBus;
  /** Cancels the bounded settle before the dry→processed crossfade engages. */
  engageTimer: number | null;
  /** Watchdog: fails the master insert open if FxBoy never confirms insert-ready. */
  masterHandshakeTimer: number | null;
}

/**
 * The lifecycle of the single master-bus FxBoy insert, surfaced to the console.
 * "engaging" = a live return is not yet processing the master (connecting/settling
 * or armed reconnect intent); "engaged" = processed master is live; "bypassed" =
 * the route is live but the performer parked it on the dry master; "failed" = it
 * failed open to the dry master and can be retried.
 */
export type MasterInsertState = "off" | "engaging" | "engaged" | "bypassed" | "failed";

export type BridgeEvent =
  | { type: "connecting"; sourceId: SuiteSourceId; sessionId: string }
  | { type: "connected"; sourceId: SuiteSourceId; sessionId: string }
  | { type: "disconnected"; sourceId: SuiteSourceId; sessionId: string; reason?: string }
  | { type: "error"; sourceId: SuiteSourceId; sessionId: string; message: string }
  | { type: "midi"; sourceId: SuiteSourceId; sessionId: string; bus: MixBoyMidiBus }
  | {
      type: "master-insert";
      sessionId: string | null;
      state: MasterInsertState;
      reason?: string;
    };

function randomSessionId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function configForSource(id: string | null | undefined): SuiteSourceConfig | undefined {
  return SUITE_SOURCES.find((source) => source.id === id);
}

export function sourceAllowsOrigin(sourceId: string, origin: string): boolean {
  return Boolean(configForSource(sourceId)?.origins.includes(origin));
}

export function suiteChannelId(sessionId: string): string {
  return `suite:${sessionId}`;
}

export function sessionIdForSuiteChannel(channelId: string): string | null {
  const prefix = "suite:";
  return channelId.startsWith(prefix) && channelId.length > prefix.length
    ? channelId.slice(prefix.length)
    : null;
}

export function canRenegotiatePeer(
  peer: Pick<RTCPeerConnection, "connectionState"> | null,
): boolean {
  return Boolean(peer && peer.connectionState !== "failed" && peer.connectionState !== "closed");
}

function isDescription(value: unknown): value is RTCSessionDescriptionInit {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { type?: unknown; sdp?: unknown };
  return candidate.type === "offer" && typeof candidate.sdp === "string";
}

export function parseSourceMessage(value: unknown): SourceMessage | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (data.protocol === MIXBOY_INSERT_PROTOCOL) {
    if (
      !["mixboy:insert-ready", "mixboy:insert-reject", "mixboy:insert-close"].includes(String(data.type)) ||
      typeof data.sessionId !== "string" ||
      data.sourceId !== "fxboy" ||
      data.transport !== MIXBOY_PCM_TRANSPORT ||
      !validPcmStreamId(data.streamId) ||
      (data.reason !== undefined && (typeof data.reason !== "string" || data.reason.length > 512))
    ) return null;
    return data as unknown as InsertControlMessage;
  }
  if (data.protocol !== MIXBOY_PROTOCOL || typeof data.sessionId !== "string") return null;
  if (typeof data.sourceId !== "string" || !configForSource(data.sourceId)) return null;
  if (data.type === "mixboy:offer") {
    if (typeof data.sourceName !== "string" || !isDescription(data.description)) return null;
    return data as unknown as OfferMessage;
  }
  if (data.type === "mixboy:ice") {
    if (data.candidate !== null && (typeof data.candidate !== "object" || !data.candidate)) return null;
    return data as unknown as IceMessage;
  }
  if (data.type === "mixboy:pcm-open" && isPcmStreamDescription(data)) {
    return data as unknown as PcmOpenMessage;
  }
  if (
    data.type === "mixboy:pcm-close" &&
    data.transport === MIXBOY_PCM_TRANSPORT &&
    validPcmStreamId(data.streamId)
  ) {
    return data as unknown as PcmCloseMessage;
  }
  if (data.type === "mixboy:midi-open" && data.transport === MIXBOY_MIDI_TRANSPORT) {
    const directions = parseMidiDirections(data.directions);
    if (!directions) return null;
    return { ...data, directions } as unknown as MidiOpenMessage;
  }
  if (data.type === "mixboy:disconnect") return data as unknown as DisconnectMessage;
  return null;
}

export class SuiteBridgeReceiver {
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly listener: (event: BridgeEvent) => void;
  private readonly midi: MixBoyMidiBroker;
  private readonly clock: MixBoyTransport;
  /** At most one session is the master insert; its return replaces the dry master. */
  private masterInsertSessionId: string | null = null;
  /** The intent to reconnect a saved master insert once its exact session redocks. */
  private masterInsertIntentSessionId: string | null = null;
  /** True once a live processed return is available to crossfade in. */
  private masterInsertReady = false;
  /** Performer bypass: keep the route live but park the master on the dry sum. */
  private masterInsertBypassed = false;

  constructor(
    private readonly mixer: MixerEngine,
    listener: (event: BridgeEvent) => void,
  ) {
    this.listener = listener;
    this.midi = new MixBoyMidiBroker(({ sourceId, sessionId, bus }) => {
      this.listener({ type: "midi", sourceId, sessionId, bus });
    });
    this.clock = new MixBoyTransport(
      120,
      (snapshot) => this.midi.publishTransport(snapshot),
      (pulse) => this.midi.publishClock(pulse),
    );
    this.midi.publishTransport(this.clock.snapshot());
    window.addEventListener("message", this.handleMessage);
  }

  connectSuite(
    config: SuiteSourceConfig,
    target: Window,
    origin = new URL(config.url).origin,
    requestedSessionId = randomSessionId(),
    instanceName = config.name,
  ): string {
    if (!config.origins.includes(origin)) throw new Error(`${origin} is not trusted for ${config.name}.`);
    const previous = this.sessions.get(requestedSessionId);
    if (previous) {
      this.closeSession(previous, "reconnecting", true);
      this.mixer.removeChannel(previous.channelId);
    }
    const session: BridgeSession = {
      sessionId: requestedSessionId,
      config,
      channelId: suiteChannelId(requestedSessionId),
      origin,
      target,
      peer: null,
      pendingCandidates: [],
      connectTimer: null,
      connectTimeout: null,
      connected: false,
      transport: null,
      pcmStreams: new Set(),
      pcmPending: new Set(),
      insertStreamId: null,
      insertReturnStreamId: null,
      insertBus: "track",
      engageTimer: null,
      masterHandshakeTimer: null,
    };
    this.sessions.set(session.sessionId, session);
    this.mixer.addSuiteChannel(session.channelId, instanceName, "Waiting for routed audio…");
    if (config.id === "fxboy") this.mixer.createAuxSend?.(session.sessionId);
    // Honour a saved master-insert intent the instant its exact session redocks.
    if (config.id === "fxboy" && this.masterInsertIntentSessionId === session.sessionId) {
      session.insertBus = "master";
      this.masterInsertSessionId = session.sessionId;
      this.masterInsertIntentSessionId = null;
      this.mixer.setMasterInsertChannel?.(session.channelId);
      this.emitMasterInsert(session.sessionId, "engaging");
    }
    this.mixer.setChannelStatus(session.channelId, "waiting", "Opening secure local send…");
    this.listener({ type: "connecting", sourceId: config.id, sessionId: session.sessionId });
    this.beginConnectLoop(session);
    return session.sessionId;
  }

  private beginConnectLoop(session: BridgeSession): void {
    if (!this.isActiveSession(session) || session.transport) return;
    if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
    const ping = () => {
      if (!this.isActiveSession(session) || session.transport) return;
      this.post(session, {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:connect",
        sessionId: session.sessionId,
        transports: [MIXBOY_PCM_TRANSPORT],
        midi: {
          transport: MIXBOY_MIDI_TRANSPORT,
          buses: [...MIXBOY_MIDI_BUSES],
          clock: this.clock.snapshot(),
        },
        controls: { protocol: MIXBOY_CONTROL_PROTOCOL },
        ...(session.config.id === "fxboy" ? {
          insert: {
            protocol: MIXBOY_INSERT_PROTOCOL,
            transport: MIXBOY_PCM_TRANSPORT,
            channels: 2,
          },
        } : {}),
      });
    };
    ping();
    session.connectTimer = window.setInterval(ping, 750);
    if (session.connectTimeout !== null) window.clearTimeout(session.connectTimeout);
    session.connectTimeout = window.setTimeout(() => {
      if (this.sessions.get(session.sessionId) === session && !session.transport) {
        if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
        session.connectTimer = null;
        this.mixer.setChannelStatus(session.channelId, "error", "Open the tool and choose MixBoy output.");
        this.listener({
          type: "error",
          sourceId: session.config.id,
          sessionId: session.sessionId,
          message: "The tool did not answer. Open it and choose MixBoy output.",
        });
      }
      session.connectTimeout = null;
    }, 30_000);
  }

  getTransport(): MixBoyTransportSnapshot { return this.clock.snapshot(); }
  playTransport(): MixBoyTransportSnapshot { return this.clock.play(); }
  stopTransport(): MixBoyTransportSnapshot { return this.clock.stop(); }
  setTransportBpm(bpm: number): MixBoyTransportSnapshot { return this.clock.setBpm(bpm); }

  sendControlInput(sessionId: string, event: {
    event: "keydown" | "keyup" | "release";
    key?: string;
    code?: string;
    repeat?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  }): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const message: MixBoyControlInputMessage = {
      protocol: MIXBOY_CONTROL_PROTOCOL,
      type: "mixboy:control-input",
      sessionId,
      sourceId: session.config.id,
      ...event,
    };
    this.post(session, message);
    return true;
  }

  private readonly handleMessage = (event: MessageEvent) => {
    const message = parseSourceMessage(event.data);
    if (!message) {
      closeTransferredPorts(event);
      return;
    }
    const session = this.sessions.get(message.sessionId);
    if (
      !session ||
      event.source !== session.target ||
      event.origin !== session.origin ||
      message.sourceId !== session.config.id ||
      !sourceAllowsOrigin(message.sourceId, event.origin)
    ) {
      closeTransferredPorts(event);
      return;
    }
    if (message.protocol === MIXBOY_INSERT_PROTOCOL) {
      closeTransferredPorts(event);
      if (message.type === "mixboy:insert-ready") {
        this.acceptInsertReady(session, message.streamId);
      } else {
        const reason = message.reason ??
          (message.type === "mixboy:insert-reject" ? "FxBoy rejected the insert input." : "FxBoy closed the insert input.");
        // A reject/close only matters for the current send; route master-bus
        // failures to the fail-open path, per-track ones to the aux path.
        if (message.streamId !== session.insertStreamId) return;
        if (session.insertBus === "master" && this.masterInsertSessionId === session.sessionId) {
          this.failMasterInsert(session, reason);
        } else {
          this.failInsert(session, reason);
        }
      }
    } else if (message.type === "mixboy:pcm-open") {
      const port = event.ports[0];
      if (!port || event.ports.length !== 1) {
        closeTransferredPorts(event);
        this.rejectPcm(session, message.streamId, "The source did not provide one PCM transport port.");
        return;
      }
      void this.acceptPcmOpen(session, message, port);
    } else if (message.type === "mixboy:midi-open") {
      const port = event.ports[0];
      if (!port || event.ports.length !== 1) {
        closeTransferredPorts(event);
        return;
      }
      this.midi.attach(session.config.id, session.sessionId, port, message.directions);
    } else {
      // Offer/ICE/close/disconnect frames never own transferred ports. Close any
      // stray channels even when the source binding itself is valid.
      closeTransferredPorts(event);
      if (message.type === "mixboy:pcm-close") {
        this.closePcmStream(session, message.streamId);
      } else if (message.type === "mixboy:offer") void this.acceptOffer(session, message);
      else if (message.type === "mixboy:ice") void this.acceptCandidate(session, message.candidate);
      else this.resetSession(session, message.reason ?? "Source disconnected");
    }
  };

  private isActiveSession(session: BridgeSession): boolean {
    return this.sessions.get(session.sessionId) === session;
  }

  private isActivePeer(session: BridgeSession, peer: RTCPeerConnection): boolean {
    return this.isActiveSession(session) && session.peer === peer;
  }

  private async acceptOffer(session: BridgeSession, message: OfferMessage): Promise<void> {
    let negotiatingPeer: RTCPeerConnection | null = null;
    try {
      if (session.transport === "pcm") return;
      session.transport = "webrtc";
      if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
      if (session.connectTimeout !== null) window.clearTimeout(session.connectTimeout);
      session.connectTimer = null;
      session.connectTimeout = null;
      let peer = session.peer;
      if (!canRenegotiatePeer(peer)) {
        const stalePeer = peer;
        session.peer = null;
        stalePeer?.close();
        const newPeer = new RTCPeerConnection({ iceServers: [] });
        peer = newPeer;
        session.peer = newPeer;
        newPeer.addEventListener("icecandidate", (event) => {
          if (!this.isActivePeer(session, newPeer)) return;
          this.post(session, {
            protocol: MIXBOY_PROTOCOL,
            type: "mixboy:ice",
            sessionId: session.sessionId,
            sourceId: session.config.id,
            candidate: event.candidate?.toJSON() ?? null,
          });
        });
        newPeer.addEventListener("track", (event) => {
          if (!this.isActivePeer(session, newPeer)) return;
          this.mixer.attachTrack(session.channelId, event.track, false);
          this.mixer.setChannelStatus(
            session.channelId,
            "live",
            "Studio Opus fallback · stereo 510 kb/s · 10 ms",
          );
        });
        newPeer.addEventListener("connectionstatechange", () => {
          if (!this.isActivePeer(session, newPeer)) return;
          if (newPeer.connectionState === "connected") {
            session.connected = true;
            this.mixer.setChannelStatus(
              session.channelId,
              "live",
              "Studio Opus fallback · stereo 510 kb/s · 10 ms",
            );
            this.listener({ type: "connected", sourceId: session.config.id, sessionId: session.sessionId });
          } else if (["disconnected", "failed", "closed"].includes(newPeer.connectionState)) {
            this.mixer.setChannelStatus(session.channelId, "error", "Send disconnected — reconnect in the tool");
            this.listener({
              type: "disconnected",
              sourceId: session.config.id,
              sessionId: session.sessionId,
              reason: newPeer.connectionState,
            });
          }
        });
      }
      if (!peer) throw new Error("Could not create the local audio receiver.");
      negotiatingPeer = peer;
      await peer.setRemoteDescription(message.description);
      if (!this.isActivePeer(session, peer)) return;
      for (const candidate of session.pendingCandidates.splice(0)) {
        await peer.addIceCandidate(candidate);
        if (!this.isActivePeer(session, peer)) return;
      }
      const answer = preferStudioOpus(await peer.createAnswer());
      if (!this.isActivePeer(session, peer)) return;
      await peer.setLocalDescription(answer);
      if (!this.isActivePeer(session, peer)) return;
      this.post(session, {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:answer",
        sessionId: session.sessionId,
        sourceId: session.config.id,
        description: peer.localDescription?.toJSON() ?? answer,
      });
    } catch (caught) {
      if (!this.isActiveSession(session)) return;
      if (negotiatingPeer && session.peer !== negotiatingPeer) return;
      const messageText = caught instanceof Error ? caught.message : "Could not connect suite audio.";
      this.mixer.setChannelStatus(session.channelId, "error", messageText);
      this.listener({ type: "error", sourceId: session.config.id, sessionId: session.sessionId, message: messageText });
    }
  }

  private async acceptPcmOpen(
    session: BridgeSession,
    message: PcmOpenMessage,
    port: MessagePort,
  ): Promise<void> {
    if (
      session.config.id === "fxboy" &&
      (session.pcmPending.size > 0 || session.pcmStreams.size > 0)
    ) {
      port.close();
      this.rejectPcm(session, message.streamId, "An FxBoy insert session accepts exactly one processed return.");
      return;
    }
    if (session.transport === "webrtc" || session.peer) {
      port.close();
      this.rejectPcm(session, message.streamId, "This session already uses the WebRTC fallback.");
      return;
    }
    session.transport = "pcm";
    session.pcmPending.add(message.streamId);
    if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
    if (session.connectTimeout !== null) window.clearTimeout(session.connectTimeout);
    session.connectTimer = null;
    session.connectTimeout = null;
    try {
      await this.mixer.attachPcmStream(
        session.channelId,
        message.streamId,
        port,
        message.sampleRate,
        (reason) => this.handlePcmSinkFailure(session, message.streamId, reason),
        () => this.handleReturnStarved(session, message.streamId),
      );
      if (
        !this.isActiveSession(session) ||
        session.transport !== "pcm" ||
        !session.pcmPending.has(message.streamId)
      ) {
        session.pcmPending.delete(message.streamId);
        this.mixer.detachPcmStream(session.channelId, message.streamId);
        return;
      }
      if (session.config.id === "fxboy") {
        if (session.insertBus === "master") await this.openMasterInsertSend(session, message.streamId);
        else await this.openInsertSend(session, message.streamId);
        return;
      }
      this.finishPcmOpen(session, message.streamId);
    } catch (caught) {
      if (!this.isActiveSession(session)) return;
      const reason = caught instanceof Error ? caught.message : "The lossless PCM receiver could not start.";
      if (session.config.id === "fxboy") {
        if (session.insertBus === "master") this.failMasterInsert(session, reason);
        else this.failInsert(session, reason);
        return;
      }
      session.pcmPending.delete(message.streamId);
      this.mixer.detachPcmStream(session.channelId, message.streamId);
      if (!session.pcmStreams.size && !session.pcmPending.size) session.transport = null;
      this.rejectPcm(session, message.streamId, reason);
      this.mixer.setChannelStatus(session.channelId, "waiting", `${reason} Trying studio WebRTC…`);
      this.beginConnectLoop(session);
    }
  }

  private finishPcmOpen(session: BridgeSession, streamId: string): void {
    session.pcmPending.delete(streamId);
    session.pcmStreams.add(streamId);
    this.mixer.setChannelStatus(
      session.channelId,
      "live",
      session.config.id === "fxboy"
        ? `${this.mixer.getAuxSendSources(session.sessionId).length} inputs · Lossless insert return`
        : "Lossless Float32 PCM · direct audio-worklet link · ~5 ms transport buffer",
    );
    this.post(session, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-ready",
      sessionId: session.sessionId,
      sourceId: session.config.id,
      transport: MIXBOY_PCM_TRANSPORT,
      streamId,
    });
    if (!session.connected) {
      session.connected = true;
      this.listener({ type: "connected", sourceId: session.config.id, sessionId: session.sessionId });
    }
  }

  private async openInsertSend(session: BridgeSession, returnStreamId: string): Promise<void> {
    session.insertReturnStreamId = returnStreamId;
    const handle = await this.mixer.openAuxPcmSend(session.sessionId, {
      onLive: () => undefined,
      onMismatch: ({ sinkRate, sourceRate }) => {
        if (session.insertReturnStreamId !== returnStreamId) return;
        this.failInsert(
          session,
          `Lossless insert needs matching sample rates (${sourceRate} Hz mixer, ${sinkRate} Hz FxBoy).`,
        );
      },
      onStall: () => {
        if (!this.isActiveSession(session) || session.insertReturnStreamId !== returnStreamId) return;
        this.listener({
          type: "error",
          sourceId: session.config.id,
          sessionId: session.sessionId,
          message: "FxBoy is falling behind on its lossless insert input.",
        });
      },
      onFailure: (reason) => {
        if (!this.isActiveSession(session) || session.insertReturnStreamId !== returnStreamId) return;
        this.failInsert(session, reason);
      },
    });
    if (!this.isActiveSession(session) || session.insertReturnStreamId !== returnStreamId) {
      handle.remotePort.close();
      this.mixer.closeAuxSend(session.sessionId);
      return;
    }
    session.insertStreamId = handle.description.streamId;
    try {
      this.post(session, {
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-open",
        sessionId: session.sessionId,
        sourceId: "fxboy",
        bus: "track",
        ...handle.description,
      }, [handle.remotePort]);
    } catch (caught) {
      try {
        handle.remotePort.close();
      } catch {
        /* transfer may already own the port */
      }
      throw caught;
    }
  }

  /**
   * Open the dedicated master-insert send for a session that is (or is becoming)
   * the master insert. Unlike {@link openInsertSend}, the source is the whole
   * post-fader master bus, not a per-track aux; the FxBoy return has already been
   * diverted onto the pre-limiter master-insert bus. The dry→processed crossfade
   * only engages once FxBoy accepts this send (see {@link acceptInsertReady}).
   */
  private async openMasterInsertSend(session: BridgeSession, returnStreamId: string): Promise<void> {
    session.insertReturnStreamId = returnStreamId;
    const guard = () =>
      this.isActiveSession(session) &&
      this.masterInsertSessionId === session.sessionId &&
      session.insertReturnStreamId === returnStreamId;
    const handle = await this.mixer.openMasterInsertSend({
      onLive: () => undefined,
      onMismatch: ({ sinkRate, sourceRate }) => {
        if (!guard()) return;
        this.failMasterInsert(
          session,
          `The master insert needs matching sample rates (${sourceRate} Hz mixer, ${sinkRate} Hz FxBoy).`,
        );
      },
      onStall: () => {
        if (!guard()) return;
        this.listener({
          type: "error",
          sourceId: session.config.id,
          sessionId: session.sessionId,
          message: "FxBoy is falling behind on the master-bus insert input.",
        });
      },
      onFailure: (reason) => {
        if (!guard()) return;
        this.failMasterInsert(session, reason);
      },
    });
    if (!guard()) {
      handle.remotePort.close();
      this.mixer.closeMasterInsertSend();
      return;
    }
    session.insertStreamId = handle.description.streamId;
    this.emitMasterInsert(session.sessionId, "engaging");
    // Watchdog: FxBoy must confirm insert-ready, or we fail open rather than sit in
    // "engaging" forever with the master-bus capture running.
    this.armMasterHandshakeWatchdog(session);
    try {
      this.post(session, {
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-open",
        sessionId: session.sessionId,
        sourceId: "fxboy",
        bus: "master",
        ...handle.description,
      }, [handle.remotePort]);
    } catch (caught) {
      try {
        handle.remotePort.close();
      } catch {
        /* transfer may already own the port */
      }
      throw caught;
    }
  }

  private acceptInsertReady(session: BridgeSession, streamId: string): void {
    if (session.config.id !== "fxboy" || streamId !== session.insertStreamId) return;
    const returnStreamId = session.insertReturnStreamId;
    // A first establish promotes the pending return to live; a mode swap (whose
    // return is already live) skips straight to engage.
    if (returnStreamId && session.pcmPending.has(returnStreamId)) {
      this.finishPcmOpen(session, returnStreamId);
    }
    if (session.insertBus === "master" && this.masterInsertSessionId === session.sessionId) {
      this.scheduleMasterEngage(session);
    }
  }

  private failInsert(session: BridgeSession, reason: string): void {
    if (session.config.id !== "fxboy") return;
    const returnStreamId = session.insertReturnStreamId;
    session.insertStreamId = null;
    session.insertReturnStreamId = null;
    this.mixer.closeAuxSend(session.sessionId);
    if (!returnStreamId) return;
    const pending = session.pcmPending.delete(returnStreamId);
    const active = session.pcmStreams.delete(returnStreamId);
    this.mixer.detachPcmStream(session.channelId, returnStreamId);
    if (!session.pcmPending.size && !session.pcmStreams.size) {
      session.transport = null;
      session.connected = false;
    }
    if (pending) this.rejectPcm(session, returnStreamId, reason);
    else if (active) this.post(session, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId: session.sessionId,
      sourceId: session.config.id,
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: returnStreamId,
      reason,
    });
    this.mixer.setChannelStatus(session.channelId, "error", `${reason} FxBoy insert disconnected; retry after matching sample rates.`);
    this.listener({
      type: "error",
      sourceId: session.config.id,
      sessionId: session.sessionId,
      message: `${reason} FxBoy insert disconnected; retry after matching sample rates.`,
    });
    this.beginConnectLoop(session);
  }

  // --- Master-bus insert ----------------------------------------------------

  /** Whether a master insert is currently designated (engaged or engaging). */
  getMasterInsert(): string | null {
    return this.masterInsertSessionId ?? this.masterInsertIntentSessionId;
  }

  /**
   * Arm a saved master-insert reconnect intent from a loaded project. The insert
   * stays disconnected (dry master, no processed audio claimed) until the exact
   * FxBoy session redocks, at which point {@link connectSuite} engages it.
   */
  restoreMasterInsert(sessionId: string | null): void {
    // Leave any live master insert first so a load is a clean transition.
    const current = this.masterInsertSessionId ? this.sessions.get(this.masterInsertSessionId) : null;
    if (current) this.disengageMaster(current, "off");
    else if (this.masterInsertSessionId) this.clearMasterInsertGraph("off");
    // Self-sufficient clean slate: after a prior FAILURE the session id is already
    // null (so neither branch above runs) yet a stale ready/bypass flag could
    // otherwise leak into the loaded project and bring the redocked insert up
    // bypassed instead of engaged.
    this.masterInsertReady = false;
    this.masterInsertBypassed = false;
    this.masterInsertIntentSessionId = sessionId;
    if (sessionId && this.sessions.has(sessionId)) {
      this.setMasterInsert(sessionId);
    } else {
      this.emitMasterInsert(sessionId, sessionId ? "engaging" : "off");
    }
  }

  /**
   * Designate (or clear, with null) the one docked FxBoy that processes the whole
   * master bus. Switching between instances is transactional: any previous master
   * insert fails open to the dry master first, so the mixer is never silent and
   * the two returns never sum. A source id that is not a docked FxBoy is rejected.
   */
  setMasterInsert(sessionId: string | null): { ok: boolean; reason?: string } {
    if (sessionId === null) {
      this.masterInsertIntentSessionId = null;
      const current = this.masterInsertSessionId ? this.sessions.get(this.masterInsertSessionId) : null;
      if (current) this.disengageMaster(current, "off");
      else this.clearMasterInsertGraph("off");
      return { ok: true };
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.config.id !== "fxboy") {
      return { ok: false, reason: "Only a docked FxBoy can be the master insert." };
    }
    if (this.masterInsertSessionId === sessionId) return { ok: true };
    // Transactionally leave any previous master insert (it fails open to dry).
    const previous = this.masterInsertSessionId ? this.sessions.get(this.masterInsertSessionId) : null;
    if (previous) this.disengageMaster(previous, "off");
    else if (this.masterInsertSessionId) this.clearMasterInsertGraph("off");

    this.masterInsertIntentSessionId = null;
    this.masterInsertSessionId = sessionId;
    session.insertBus = "master";
    const returnStreamId = session.insertReturnStreamId;
    if (session.connected && returnStreamId && session.pcmStreams.has(returnStreamId)) {
      // An established per-track session swaps to master in place, click-free.
      void this.switchInsertToMaster(session);
    } else {
      // Not yet established: arm the graph so the establish path opens the master
      // send and routes the return to the pre-limiter master-insert bus.
      this.mixer.setMasterInsertChannel?.(session.channelId);
      this.emitMasterInsert(sessionId, "engaging");
    }
    return { ok: true };
  }

  private async switchInsertToMaster(session: BridgeSession): Promise<void> {
    const returnStreamId = session.insertReturnStreamId;
    if (!returnStreamId) return;
    this.emitMasterInsert(session.sessionId, "engaging");
    // Divert the live return onto the pre-limiter master bus and drop the strip
    // from the sum (no cycle) BEFORE the master content arrives; the wet gain is
    // still 0, so nothing is audible until the crossfade engages.
    this.mixer.setMasterInsertChannel(session.channelId);
    // Replace the per-track aux feed with the dedicated master-bus send. The aux
    // send's source links persist (closed capture only), so per-track routing is
    // restored intact if the master insert is later turned off.
    this.mixer.closeAuxSend?.(session.sessionId);
    try {
      await this.openMasterInsertSend(session, returnStreamId);
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : "Could not open the master-bus insert send.";
      this.failMasterInsert(session, reason);
    }
  }

  private armMasterHandshakeWatchdog(session: BridgeSession): void {
    if (session.masterHandshakeTimer !== null) window.clearTimeout(session.masterHandshakeTimer);
    session.masterHandshakeTimer = window.setTimeout(() => {
      session.masterHandshakeTimer = null;
      if (this.masterInsertSessionId !== session.sessionId || !this.isActiveSession(session)) return;
      if (this.masterInsertReady) return; // FxBoy confirmed after all
      this.failMasterInsert(session, "FxBoy did not confirm the master insert.");
    }, MASTER_HANDSHAKE_TIMEOUT_MS);
  }

  private clearMasterHandshakeWatchdog(session: BridgeSession): void {
    if (session.masterHandshakeTimer !== null) {
      window.clearTimeout(session.masterHandshakeTimer);
      session.masterHandshakeTimer = null;
    }
  }

  private scheduleMasterEngage(session: BridgeSession): void {
    this.clearMasterHandshakeWatchdog(session);
    if (session.engageTimer !== null) window.clearTimeout(session.engageTimer);
    session.engageTimer = window.setTimeout(() => {
      session.engageTimer = null;
      if (this.masterInsertSessionId !== session.sessionId || !this.isActiveSession(session)) return;
      if (session.insertBus !== "master") return;
      this.masterInsertReady = true;
      if (this.masterInsertBypassed) {
        // The route is live but the performer parked it on the dry master.
        this.mixer.setChannelStatus(session.channelId, "live", "Master bus insert · bypassed (dry)");
        this.emitMasterInsert(session.sessionId, "bypassed");
        return;
      }
      this.mixer.engageMasterInsert();
      this.mixer.setChannelStatus(session.channelId, "live", "Master bus insert · processing the full mix");
      this.emitMasterInsert(session.sessionId, "engaged");
    }, MASTER_ENGAGE_SETTLE_MS);
  }

  /**
   * Park (or restore) the engaged master insert on the dry master without tearing
   * the route down. Click-free; the designation and the live return are kept, so
   * un-bypassing re-engages instantly. A no-op when nothing is live yet.
   */
  setMasterInsertBypass(bypassed: boolean): void {
    this.masterInsertBypassed = bypassed;
    const sessionId = this.masterInsertSessionId;
    if (!sessionId || !this.masterInsertReady) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (bypassed) {
      this.mixer.disengageMasterInsert();
      this.mixer.setChannelStatus(session.channelId, "live", "Master bus insert · bypassed (dry)");
      this.emitMasterInsert(sessionId, "bypassed");
    } else {
      this.mixer.engageMasterInsert();
      this.mixer.setChannelStatus(session.channelId, "live", "Master bus insert · processing the full mix");
      this.emitMasterInsert(sessionId, "engaged");
    }
  }

  isMasterInsertBypassed(): boolean {
    return this.masterInsertBypassed;
  }

  /** Fail the master insert open: crossfade to the dry master and warn + retry. */
  private failMasterInsert(session: BridgeSession, reason: string): void {
    if (this.masterInsertSessionId !== session.sessionId) return;
    this.disengageMaster(session, "failed", reason);
    this.listener({
      type: "error",
      sourceId: session.config.id,
      sessionId: session.sessionId,
      message: `${reason} Master insert failed open to the dry mix — retry after both apps use the same sample rate.`,
    });
  }

  /**
   * Leave the master insert: click-free crossfade back to the dry master, close
   * the dedicated send, undo the return diversion, and (if its return is still
   * live) restore the session's ordinary per-track insert.
   */
  private disengageMaster(session: BridgeSession, endState: MasterInsertState, reason?: string): void {
    if (this.masterInsertSessionId !== session.sessionId) return;
    if (session.engageTimer !== null) {
      window.clearTimeout(session.engageTimer);
      session.engageTimer = null;
    }
    this.clearMasterHandshakeWatchdog(session);
    this.clearMasterInsertGraph(endState, reason);
    session.insertBus = "track";
    session.insertStreamId = null;
    const returnStreamId = session.insertReturnStreamId;
    if (this.isActiveSession(session) && session.connected && returnStreamId && session.pcmStreams.has(returnStreamId)) {
      this.mixer.setChannelStatus(session.channelId, "live", `${this.mixer.getAuxSendSources(session.sessionId).length} inputs · Lossless insert return`);
      void this.openInsertSend(session, returnStreamId).catch((caught) => {
        if (!this.isActiveSession(session)) return;
        this.failInsert(session, caught instanceof Error ? caught.message : "Could not restore the FxBoy insert.");
      });
    }
  }

  /** Fail the master graph open with no live session to restore (removal/teardown). */
  private clearMasterInsertGraph(endState: MasterInsertState, reason?: string): void {
    this.mixer.disengageMasterInsert();
    this.mixer.closeMasterInsertSend();
    this.mixer.setMasterInsertChannel(null);
    this.masterInsertSessionId = null;
    this.masterInsertReady = false;
    // Turning the insert fully off clears the parked/bypass preference; a failure
    // keeps it so a Retry restores the performer's last dry/wet choice.
    if (endState === "off") this.masterInsertBypassed = false;
    this.emitMasterInsert(null, endState, reason);
  }

  private emitMasterInsert(sessionId: string | null, state: MasterInsertState, reason?: string): void {
    this.listener({ type: "master-insert", sessionId, state, reason });
  }

  private rejectPcm(session: BridgeSession, streamId: string, reason: string): void {
    this.post(session, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-reject",
      sessionId: session.sessionId,
      sourceId: session.config.id,
      transport: MIXBOY_PCM_TRANSPORT,
      streamId,
      reason,
    });
  }

  private closePcmStream(session: BridgeSession, streamId: string): void {
    const wasPending = session.pcmPending.delete(streamId);
    const wasAttached = session.pcmStreams.delete(streamId);
    if (!wasPending && !wasAttached) return;
    this.mixer.detachPcmStream(session.channelId, streamId);
    if (session.config.id === "fxboy" && session.insertReturnStreamId === streamId) {
      // Losing the master insert's return fails it open to the dry master.
      if (this.masterInsertSessionId === session.sessionId) {
        this.failMasterInsert(session, "The master insert return closed.");
      }
      session.insertReturnStreamId = null;
      session.insertStreamId = null;
      this.mixer.closeAuxSend(session.sessionId);
    }
    if (!session.pcmStreams.size && !session.pcmPending.size) {
      session.transport = null;
      session.connected = false;
      this.mixer.setChannelStatus(
        session.channelId,
        "waiting",
        "Lossless route ready · waiting for source audio…",
      );
      this.beginConnectLoop(session);
    }
  }

  /**
   * A live return that has gone completely silent past the worklet's starve
   * window. It only matters for the master insert: while engaged, the dry master
   * is crossfaded to 0, so a dead return would play SILENCE instead of the mix.
   * Fail it open to the dry master (with a Retry) — exactly as a hard route loss
   * does. An ordinary per-track return that starves is left alone (it auto-resumes
   * when audio returns), so this never tears down a merely-paused source.
   */
  private handleReturnStarved(session: BridgeSession, streamId: string): void {
    if (this.masterInsertSessionId !== session.sessionId) return;
    if (session.insertReturnStreamId !== streamId) return;
    this.failMasterInsert(session, "The master insert stopped producing audio.");
  }

  private handlePcmSinkFailure(
    session: BridgeSession,
    streamId: string,
    reason: string,
  ): void {
    if (!this.isActiveSession(session)) return;
    if (!session.pcmPending.has(streamId) && !session.pcmStreams.has(streamId)) return;
    this.closePcmStream(session, streamId);
    this.post(session, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId: session.sessionId,
      sourceId: session.config.id,
      transport: MIXBOY_PCM_TRANSPORT,
      streamId,
      reason,
    });
    this.mixer.setChannelStatus(
      session.channelId,
      "error",
      `${reason} Reconnect from the source tool.`,
    );
  }

  private async acceptCandidate(
    session: BridgeSession,
    candidate: RTCIceCandidateInit | null,
  ): Promise<void> {
    const peer = session.peer;
    if (!peer?.remoteDescription) {
      session.pendingCandidates.push(candidate);
      return;
    }
    try {
      await peer.addIceCandidate(candidate);
    } catch (caught) {
      if (!this.isActivePeer(session, peer)) return;
      this.listener({
        type: "error",
        sourceId: session.config.id,
        sessionId: session.sessionId,
        message: caught instanceof Error ? caught.message : "ICE negotiation failed.",
      });
    }
  }

  private post(session: BridgeSession, message: object, transfer?: Transferable[]): void {
    if (transfer?.length) session.target.postMessage(message, session.origin, transfer);
    else session.target.postMessage(message, session.origin);
  }

  setFxInsertSources(sessionId: string, channelIds: readonly string[]): string[] {
    const session = this.sessions.get(sessionId);
    if (!session || session.config.id !== "fxboy") return [];
    // The master insert processes the whole master bus; it cannot select any
    // per-track source (and so can never select a return or form a cycle).
    if (this.masterInsertSessionId === sessionId || this.masterInsertIntentSessionId === sessionId) {
      return this.mixer.getAuxSendSources(sessionId);
    }
    const fxReturnIds = new Set(
      [...this.sessions.values()]
        .filter((candidate) => candidate.config.id === "fxboy")
        .map((candidate) => candidate.channelId),
    );
    const selected = this.mixer.setAuxSendSources(
      sessionId,
      channelIds.filter((channelId) => !fxReturnIds.has(channelId)),
    );
    if (session.connected) {
      this.mixer.setChannelStatus(
        session.channelId,
        "live",
        `${selected.length} inputs · Lossless insert return`,
      );
    }
    return selected;
  }

  getFxInsertSources(sessionId: string): string[] {
    const session = this.sessions.get(sessionId);
    return session?.config.id === "fxboy" ? this.mixer.getAuxSendSources(sessionId) : [];
  }

  disconnectSession(sessionId: string, reason = "Removed from MixBoy", removeChannel = true): void {
    const session = this.sessions.get(sessionId);
    if (session) this.closeSession(session, reason, true);
    // Explicit removal drops any preserved master-insert reconnect intent.
    if (this.masterInsertIntentSessionId === sessionId) {
      this.masterInsertIntentSessionId = null;
      this.emitMasterInsert(null, "off");
    }
    if (removeChannel) this.mixer.removeChannel(session?.channelId ?? suiteChannelId(sessionId));
  }

  disconnectSource(sourceId: SuiteSourceId, reason = "Removed from MixBoy", removeChannel = true): void {
    for (const session of [...this.sessions.values()]) {
      if (session.config.id !== sourceId) continue;
      const wasIntent = this.masterInsertIntentSessionId === session.sessionId;
      this.closeSession(session, reason, true);
      if (wasIntent) {
        this.masterInsertIntentSessionId = null;
        this.emitMasterInsert(null, "off");
      }
      if (removeChannel) this.mixer.removeChannel(session.channelId);
    }
  }

  private closeSession(session: BridgeSession, reason: string, notify: boolean): void {
    // A teardown of the master insert fails it open to the dry master. The
    // reconnect intent is preserved so a same-id re-dock re-engages; explicit
    // removal (disconnectSession/Source) clears that intent afterwards.
    if (this.masterInsertSessionId === session.sessionId) {
      if (session.engageTimer !== null) {
        window.clearTimeout(session.engageTimer);
        session.engageTimer = null;
      }
      this.clearMasterHandshakeWatchdog(session);
      this.clearMasterInsertGraph("off");
      this.masterInsertIntentSessionId = session.sessionId;
    }
    this.sendControlInput(session.sessionId, { event: "release" });
    if (notify) {
      this.post(session, {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:disconnect",
        sessionId: session.sessionId,
        sourceId: session.config.id,
        reason,
      });
    }
    if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
    if (session.connectTimeout !== null) window.clearTimeout(session.connectTimeout);
    this.sessions.delete(session.sessionId);
    session.peer?.close();
    this.midi.detach(session.sessionId);
    if (session.config.id === "fxboy") this.mixer.removeAuxSend?.(session.sessionId);
    this.mixer.detachPcmStream(session.channelId);
    this.mixer.setChannelStatus(session.channelId, "error", reason);
    this.listener({
      type: "disconnected",
      sourceId: session.config.id,
      sessionId: session.sessionId,
      reason,
    });
  }

  private resetSession(session: BridgeSession, reason: string): void {
    if (!this.isActiveSession(session)) return;
    // A route loss on the master insert fails open to the dry master but keeps the
    // designation armed, so it re-engages automatically once the session reconnects.
    if (this.masterInsertSessionId === session.sessionId) {
      if (session.engageTimer !== null) {
        window.clearTimeout(session.engageTimer);
        session.engageTimer = null;
      }
      this.masterInsertReady = false;
      this.mixer.disengageMasterInsert();
      this.mixer.closeMasterInsertSend();
      this.emitMasterInsert(session.sessionId, "engaging", reason);
    }
    this.sendControlInput(session.sessionId, { event: "release" });
    if (session.connectTimer !== null) window.clearInterval(session.connectTimer);
    if (session.connectTimeout !== null) window.clearTimeout(session.connectTimeout);
    session.connectTimer = null;
    session.connectTimeout = null;
    session.peer?.close();
    session.peer = null;
    session.pendingCandidates = [];
    this.midi.detach(session.sessionId);
    this.mixer.detachPcmStream(session.channelId);
    if (session.config.id === "fxboy") {
      const selected = this.mixer.getAuxSendSources(session.sessionId);
      this.mixer.removeAuxSend?.(session.sessionId);
      this.mixer.createAuxSend?.(session.sessionId);
      this.mixer.setAuxSendSources(session.sessionId, selected);
    }
    session.connected = false;
    session.transport = null;
    session.pcmStreams.clear();
    session.pcmPending.clear();
    session.insertStreamId = null;
    session.insertReturnStreamId = null;
    this.mixer.setChannelStatus(session.channelId, "waiting", `${reason} · ready to reconnect…`);
    this.listener({ type: "disconnected", sourceId: session.config.id, sessionId: session.sessionId, reason });
    this.beginConnectLoop(session);
  }

  destroy(): void {
    window.removeEventListener("message", this.handleMessage);
    for (const session of [...this.sessions.values()]) this.closeSession(session, "Mixer closed", true);
    this.midi.destroy();
    this.clock.destroy();
  }
}

function closeTransferredPorts(event: MessageEvent): void {
  for (const port of event.ports) {
    try {
      port.close();
    } catch {
      /* already closed */
    }
  }
}
