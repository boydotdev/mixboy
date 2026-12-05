import { describe, expect, it } from "vitest";
import {
  MIXBOY_MIDI_BUSES,
  MIXBOY_MIDI_TRANSPORT,
  isMidiBytes,
  parseMidiDirections,
  parseMidiSourcePacket,
} from "./protocol";

describe("MixBoy internal MIDI protocol", () => {
  it("publishes exactly four named MIDI buses", () => {
    expect(MIXBOY_MIDI_BUSES).toEqual(["A", "B", "C", "D"]);
  });

  it("accepts complete non-SysEx MIDI messages", () => {
    expect(isMidiBytes([0x90, 60, 127])).toBe(true);
    expect(isMidiBytes([0xc2, 9])).toBe(true);
    expect(isMidiBytes([0xf8])).toBe(true);
    expect(isMidiBytes([0xf2, 1, 2])).toBe(true);
    expect(isMidiBytes([0xf0, 1, 0xf7])).toBe(false);
    expect(isMidiBytes([0x90, 60])).toBe(false);
    expect(isMidiBytes([0x90, 60, 128])).toBe(false);
    expect(isMidiBytes([60, 1, 2])).toBe(false);
  });

  it("parses directions, subscriptions, and ordered send packets strictly", () => {
    expect(parseMidiDirections(["send", "receive"])).toEqual(["send", "receive"]);
    expect(parseMidiDirections(["send", "send"])).toBeNull();
    expect(parseMidiSourcePacket({
      type: "mixboy:midi-send",
      transport: MIXBOY_MIDI_TRANSPORT,
      bus: "B",
      sequence: 42,
      bytes: [0x90, 64, 100],
    })).toMatchObject({ bus: "B", sequence: 42 });
    expect(parseMidiSourcePacket({
      type: "mixboy:midi-subscribe",
      transport: MIXBOY_MIDI_TRANSPORT,
      buses: ["A", "D"],
    })).toMatchObject({ buses: ["A", "D"] });
    expect(parseMidiSourcePacket({
      type: "mixboy:midi-subscribe",
      transport: MIXBOY_MIDI_TRANSPORT,
      buses: ["A", "A"],
    })).toBeNull();
  });
});
