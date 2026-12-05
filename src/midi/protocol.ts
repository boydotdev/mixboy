export const MIXBOY_MIDI_TRANSPORT = "mixboy-midi-v1" as const;
export const MIXBOY_MIDI_BUSES = ["A", "B", "C", "D"] as const;

export type MixBoyMidiBus = (typeof MIXBOY_MIDI_BUSES)[number];
export type MixBoyMidiDirection = "send" | "receive";

export interface MixBoyMidiOpenDescription {
  transport: typeof MIXBOY_MIDI_TRANSPORT;
  directions: MixBoyMidiDirection[];
}

export interface MixBoyMidiSendPacket {
  type: "mixboy:midi-send";
  transport: typeof MIXBOY_MIDI_TRANSPORT;
  bus: MixBoyMidiBus;
  sequence: number;
  bytes: number[];
}

export interface MixBoyMidiSubscribePacket {
  type: "mixboy:midi-subscribe";
  transport: typeof MIXBOY_MIDI_TRANSPORT;
  buses: MixBoyMidiBus[];
}

export interface MixBoyMidiClosePacket {
  type: "mixboy:midi-close";
  transport: typeof MIXBOY_MIDI_TRANSPORT;
}

export type MixBoyMidiSourcePacket =
  | MixBoyMidiSendPacket
  | MixBoyMidiSubscribePacket
  | MixBoyMidiClosePacket;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isMixBoyMidiBus(value: unknown): value is MixBoyMidiBus {
  return typeof value === "string" && MIXBOY_MIDI_BUSES.includes(value as MixBoyMidiBus);
}

export function parseMidiDirections(value: unknown): MixBoyMidiDirection[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null;
  const directions = value.filter(
    (direction): direction is MixBoyMidiDirection => direction === "send" || direction === "receive",
  );
  if (directions.length !== value.length || new Set(directions).size !== directions.length) return null;
  return directions;
}

/** Strict, complete MIDI 1.0 short messages. SysEx and undefined statuses are rejected. */
export function isMidiBytes(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return false;
  if (!value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) return false;
  const [status, ...data] = value;
  if (status < 0x80 || data.some((byte) => byte > 0x7f)) return false;

  if (status < 0xf0) {
    const command = status & 0xf0;
    const expectedLength = command === 0xc0 || command === 0xd0 ? 2 : 3;
    return value.length === expectedLength;
  }

  const systemLengths = new Map<number, number>([
    [0xf1, 2],
    [0xf2, 3],
    [0xf3, 2],
    [0xf6, 1],
    [0xf8, 1],
    [0xfa, 1],
    [0xfb, 1],
    [0xfc, 1],
    [0xfe, 1],
    [0xff, 1],
  ]);
  return systemLengths.get(status) === value.length;
}

export function parseMidiSourcePacket(value: unknown): MixBoyMidiSourcePacket | null {
  if (!isRecord(value) || value.transport !== MIXBOY_MIDI_TRANSPORT) return null;
  if (value.type === "mixboy:midi-send") {
    if (
      !isMixBoyMidiBus(value.bus) ||
      !Number.isInteger(value.sequence) ||
      (value.sequence as number) < 0 ||
      (value.sequence as number) > 0xffff_ffff ||
      !isMidiBytes(value.bytes)
    ) return null;
    return value as unknown as MixBoyMidiSendPacket;
  }
  if (value.type === "mixboy:midi-subscribe") {
    if (
      !Array.isArray(value.buses) ||
      value.buses.length > MIXBOY_MIDI_BUSES.length ||
      !value.buses.every(isMixBoyMidiBus) ||
      new Set(value.buses).size !== value.buses.length
    ) return null;
    return value as unknown as MixBoyMidiSubscribePacket;
  }
  if (value.type === "mixboy:midi-close") return value as unknown as MixBoyMidiClosePacket;
  return null;
}
