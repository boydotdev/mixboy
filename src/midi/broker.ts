import type { SuiteSourceId } from "../audio/bridge";
import {
  MIXBOY_MIDI_BUSES,
  MIXBOY_MIDI_TRANSPORT,
  parseMidiSourcePacket,
  type MixBoyMidiBus,
  type MixBoyMidiDirection,
  type MixBoyMidiSendPacket,
} from "./protocol";
import type { MixBoyClockPulse, MixBoyTransportSnapshot } from "./transport";

const MAX_PACKETS_PER_SECOND = 4_096;

interface MidiEndpoint {
  sessionId: string;
  sourceId: SuiteSourceId;
  port: MessagePort;
  directions: Set<MixBoyMidiDirection>;
  subscriptions: Set<MixBoyMidiBus>;
  activeNotes: Map<string, { bus: MixBoyMidiBus; channel: number; note: number }>;
  lastSequence: number;
  windowStartedAt: number;
  packetCount: number;
  closing: boolean;
}

export interface MixBoyMidiActivity {
  sessionId: string;
  sourceId: SuiteSourceId;
  bus: MixBoyMidiBus;
}

export class MixBoyMidiBroker {
  private readonly endpoints = new Map<string, MidiEndpoint>();
  private transport: MixBoyTransportSnapshot | null = null;
  private clockSequence = 0;

  constructor(
    private readonly onActivity: (event: MixBoyMidiActivity) => void = () => undefined,
    private readonly now: () => number = () => performance.now(),
  ) {}

  attach(
    sourceId: SuiteSourceId,
    sessionId: string,
    port: MessagePort,
    directions: readonly MixBoyMidiDirection[],
  ): void {
    this.detach(sessionId);
    const endpoint: MidiEndpoint = {
      sessionId,
      sourceId,
      port,
      directions: new Set(directions),
      subscriptions: new Set(),
      activeNotes: new Map(),
      lastSequence: 0,
      windowStartedAt: this.now(),
      packetCount: 0,
      closing: false,
    };
    this.endpoints.set(sessionId, endpoint);
    port.onmessage = (event) => this.receive(endpoint, event.data);
    port.onmessageerror = () => this.detach(sessionId);
    port.start();
    try {
      port.postMessage({
        type: "mixboy:midi-ready",
        transport: MIXBOY_MIDI_TRANSPORT,
        buses: [...MIXBOY_MIDI_BUSES],
        ...(this.transport ? { clock: this.transport } : {}),
      });
    } catch {
      this.detach(sessionId);
    }
  }

  has(sessionId: string): boolean {
    return this.endpoints.has(sessionId);
  }

  detach(sessionId: string): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint || endpoint.closing) return;
    endpoint.closing = true;
    this.flushNotes(endpoint);
    this.endpoints.delete(sessionId);
    endpoint.port.onmessage = null;
    endpoint.port.onmessageerror = null;
    endpoint.port.close();
  }

  destroy(): void {
    for (const sessionId of [...this.endpoints.keys()]) this.detach(sessionId);
  }

  publishTransport(snapshot: MixBoyTransportSnapshot): void {
    const previous = this.transport;
    this.transport = { ...snapshot };
    for (const endpoint of [...this.endpoints.values()]) {
      if (!endpoint.directions.has("receive")) continue;
      try {
        endpoint.port.postMessage({
          type: "mixboy:transport",
          transport: MIXBOY_MIDI_TRANSPORT,
          ...snapshot,
        });
        if (previous?.playing !== snapshot.playing) {
          this.sendRealtime(endpoint, snapshot.playing ? 0xfa : 0xfc);
        }
      } catch {
        this.detach(endpoint.sessionId);
      }
    }
  }

  publishClock(_clock: MixBoyClockPulse): void {
    for (const endpoint of [...this.endpoints.values()]) {
      if (!endpoint.directions.has("receive")) continue;
      try {
        // MIDI realtime is global per cable, not per logical channel bus. One
        // subscribed bus carries the compatibility clock so A-D subscribers
        // never receive four clocks and accidentally multiply tempo.
        this.sendRealtime(endpoint, 0xf8);
      } catch {
        this.detach(endpoint.sessionId);
      }
    }
  }

  private sendRealtime(endpoint: MidiEndpoint, status: number): void {
    const bus = endpoint.subscriptions.values().next().value as MixBoyMidiBus | undefined;
    if (!bus) return;
    endpoint.port.postMessage({
      type: "mixboy:midi",
      transport: MIXBOY_MIDI_TRANSPORT,
      bus,
      from: "mixboy",
      sequence: this.clockSequence++ >>> 0,
      bytes: [status],
    });
  }

  private receive(endpoint: MidiEndpoint, value: unknown): void {
    if (this.endpoints.get(endpoint.sessionId) !== endpoint) return;
    const packet = parseMidiSourcePacket(value);
    if (!packet) return;
    if (packet.type === "mixboy:midi-close") {
      this.detach(endpoint.sessionId);
      return;
    }
    if (packet.type === "mixboy:midi-subscribe") {
      if (!endpoint.directions.has("receive")) return;
      const previouslySubscribed = endpoint.subscriptions.size > 0;
      endpoint.subscriptions = new Set(packet.buses);
      if (!previouslySubscribed && endpoint.subscriptions.size && this.transport?.playing) {
        this.sendRealtime(endpoint, 0xfa);
      }
      return;
    }
    if (!endpoint.directions.has("send") || !this.withinRateLimit(endpoint)) return;
    endpoint.lastSequence = packet.sequence;
    this.trackNotes(endpoint, packet);
    this.forward(endpoint, packet.bus, packet.sequence, packet.bytes);
    this.onActivity({ sessionId: endpoint.sessionId, sourceId: endpoint.sourceId, bus: packet.bus });
  }

  private withinRateLimit(endpoint: MidiEndpoint): boolean {
    const now = this.now();
    if (now - endpoint.windowStartedAt >= 1_000) {
      endpoint.windowStartedAt = now;
      endpoint.packetCount = 0;
    }
    endpoint.packetCount += 1;
    return endpoint.packetCount <= MAX_PACKETS_PER_SECOND;
  }

  private trackNotes(endpoint: MidiEndpoint, packet: MixBoyMidiSendPacket): void {
    const [status, note, velocity] = packet.bytes;
    if (status >= 0xf0 || note === undefined) return;
    const command = status & 0xf0;
    if (command !== 0x80 && command !== 0x90) return;
    const channel = status & 0x0f;
    const key = `${packet.bus}:${channel}:${note}`;
    if (command === 0x90 && (velocity ?? 0) > 0) {
      endpoint.activeNotes.set(key, { bus: packet.bus, channel, note });
    } else {
      endpoint.activeNotes.delete(key);
    }
  }

  private forward(
    sender: MidiEndpoint,
    bus: MixBoyMidiBus,
    sequence: number,
    bytes: number[],
  ): void {
    for (const recipient of this.endpoints.values()) {
      if (
        recipient === sender ||
        !recipient.directions.has("receive") ||
        !recipient.subscriptions.has(bus)
      ) continue;
      try {
        recipient.port.postMessage({
          type: "mixboy:midi",
          transport: MIXBOY_MIDI_TRANSPORT,
          bus,
          from: sender.sourceId,
          sequence,
          bytes: [...bytes],
        });
      } catch {
        this.detach(recipient.sessionId);
      }
    }
  }

  private flushNotes(endpoint: MidiEndpoint): void {
    if (!endpoint.directions.has("send") || !endpoint.activeNotes.size) return;
    const affected = new Set<string>();
    let sequence = endpoint.lastSequence;
    for (const { bus, channel, note } of endpoint.activeNotes.values()) {
      sequence = (sequence + 1) >>> 0;
      this.forward(endpoint, bus, sequence, [0x80 | channel, note, 0]);
      affected.add(`${bus}:${channel}`);
    }
    for (const key of affected) {
      const [bus, channelText] = key.split(":") as [MixBoyMidiBus, string];
      const channel = Number(channelText);
      sequence = (sequence + 1) >>> 0;
      this.forward(endpoint, bus, sequence, [0xb0 | channel, 120, 0]);
      sequence = (sequence + 1) >>> 0;
      this.forward(endpoint, bus, sequence, [0xb0 | channel, 123, 0]);
    }
    endpoint.activeNotes.clear();
  }
}
