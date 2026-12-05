import { describe, expect, it, vi } from "vitest";
import { MixBoyMidiBroker } from "./broker";
import { MIXBOY_MIDI_TRANSPORT } from "./protocol";

class FakePort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  sent: unknown[] = [];
  start = vi.fn();
  close = vi.fn();
  postMessage = vi.fn((message: unknown) => this.sent.push(message));
  receive(message: unknown): void {
    this.onmessage?.({ data: message } as MessageEvent);
  }
}

const subscribe = (port: FakePort, buses: string[]) => port.receive({
  type: "mixboy:midi-subscribe",
  transport: MIXBOY_MIDI_TRANSPORT,
  buses,
});

const send = (port: FakePort, bus: string, sequence: number, bytes: number[]) => port.receive({
  type: "mixboy:midi-send",
  transport: MIXBOY_MIDI_TRANSPORT,
  bus,
  sequence,
  bytes,
});

describe("MixBoyMidiBroker", () => {
  it("publishes shared transport state and standard MIDI clock on every subscribed bus", () => {
    const broker = new MixBoyMidiBroker();
    const receiver = new FakePort();
    broker.publishTransport({ playing: false, bpm: 120, revision: 0, positionBeats: 0, changedAt: 1 });
    broker.attach("chordboy", "chord", receiver as unknown as MessagePort, ["receive"]);
    subscribe(receiver, ["A", "D"]);
    broker.publishTransport({ playing: true, bpm: 128, revision: 1, positionBeats: 0, changedAt: 2 });
    broker.publishClock({ pulse: 9, at: 42 });
    broker.publishTransport({ playing: false, bpm: 128, revision: 2, positionBeats: 1, changedAt: 3 });

    expect(receiver.sent[0]).toMatchObject({ type: "mixboy:midi-ready", clock: { playing: false, bpm: 120 } });
    expect(receiver.sent).toContainEqual(expect.objectContaining({ type: "mixboy:transport", playing: true, bpm: 128 }));
    const realtime = receiver.sent.filter((packet) =>
      (packet as { type?: string }).type === "mixboy:midi" &&
      [0xfa, 0xf8, 0xfc].includes((packet as { bytes: number[] }).bytes[0] ?? -1),
    );
    expect(realtime).toEqual([
      expect.objectContaining({ bus: "A", from: "mixboy", bytes: [0xfa] }),
      expect.objectContaining({ bus: "A", from: "mixboy", bytes: [0xf8] }),
      expect.objectContaining({ bus: "A", from: "mixboy", bytes: [0xfc] }),
    ]);
  });

  it("starts a receiver that subscribes while the global transport is already playing", () => {
    const broker = new MixBoyMidiBroker();
    broker.publishTransport({ playing: true, bpm: 120, revision: 4, positionBeats: 8, changedAt: 10 });
    const receiver = new FakePort();
    broker.attach("fxboy", "late-fx", receiver as unknown as MessagePort, ["receive"]);
    subscribe(receiver, ["A", "B", "C", "D"]);
    subscribe(receiver, ["A", "B", "C", "D"]);
    expect(receiver.sent.filter((packet) =>
      (packet as { type?: string }).type === "mixboy:midi" &&
      (packet as { bytes?: number[] }).bytes?.[0] === 0xfa,
    )).toHaveLength(1);
  });

  it("routes ordered messages only to subscribed receivers without loopback", () => {
    const activity = vi.fn();
    const broker = new MixBoyMidiBroker(activity);
    const chord = new FakePort();
    const timbral = new FakePort();
    const chop = new FakePort();
    broker.attach("chordboy", "chord", chord as unknown as MessagePort, ["send"]);
    broker.attach("timbral", "timbral", timbral as unknown as MessagePort, ["receive"]);
    broker.attach("chopboy", "chop", chop as unknown as MessagePort, ["send", "receive"]);
    subscribe(timbral, ["A"]);
    subscribe(chop, ["B"]);

    send(chord, "A", 7, [0x90, 60, 110]);
    send(chord, "A", 8, [0x80, 60, 0]);
    expect(timbral.sent.slice(1)).toEqual([
      expect.objectContaining({ type: "mixboy:midi", bus: "A", sequence: 7, bytes: [0x90, 60, 110] }),
      expect.objectContaining({ type: "mixboy:midi", bus: "A", sequence: 8, bytes: [0x80, 60, 0] }),
    ]);
    expect(chop.sent).toHaveLength(1);
    expect(chord.sent).toHaveLength(1);
    expect(activity).toHaveBeenCalledTimes(2);
    expect(activity).toHaveBeenLastCalledWith({
      sessionId: "chord",
      sourceId: "chordboy",
      bus: "A",
    });
  });

  it("keeps all four MIDI buses independent across duplicate tool endpoints", () => {
    const broker = new MixBoyMidiBroker();
    const firstKit = new FakePort();
    const secondKit = new FakePort();
    const timbral = new FakePort();
    broker.attach("kitboy", "kit-one", firstKit as unknown as MessagePort, ["send"]);
    broker.attach("kitboy", "kit-two", secondKit as unknown as MessagePort, ["send"]);
    broker.attach("timbral", "timbral-one", timbral as unknown as MessagePort, ["receive"]);
    subscribe(timbral, ["A", "B", "C", "D"]);

    for (const [index, bus] of ["A", "B", "C", "D"].entries()) {
      send(index % 2 ? secondKit : firstKit, bus, index + 1, [0x90, 60 + index, 100]);
    }

    expect(timbral.sent.slice(1)).toEqual([
      expect.objectContaining({ bus: "A", from: "kitboy", sequence: 1 }),
      expect.objectContaining({ bus: "B", from: "kitboy", sequence: 2 }),
      expect.objectContaining({ bus: "C", from: "kitboy", sequence: 3 }),
      expect.objectContaining({ bus: "D", from: "kitboy", sequence: 4 }),
    ]);
  });

  it("rejects malformed packets and flushes active notes when a sender leaves", () => {
    const broker = new MixBoyMidiBroker();
    const chord = new FakePort();
    const timbral = new FakePort();
    broker.attach("chordboy", "chord", chord as unknown as MessagePort, ["send"]);
    broker.attach("timbral", "timbral", timbral as unknown as MessagePort, ["receive"]);
    subscribe(timbral, ["D"]);
    send(chord, "D", 10, [0x90, 67, 100]);
    send(chord, "D", 11, [0xf0, 1, 0xf7]);
    broker.detach("chord");

    expect(timbral.sent.slice(1)).toEqual([
      expect.objectContaining({ bytes: [0x90, 67, 100] }),
      expect.objectContaining({ bytes: [0x80, 67, 0] }),
      expect.objectContaining({ bytes: [0xb0, 120, 0] }),
      expect.objectContaining({ bytes: [0xb0, 123, 0] }),
    ]);
    expect(chord.close).toHaveBeenCalledOnce();
  });

  it("replaces a session port and ignores sends from receive-only endpoints", () => {
    const broker = new MixBoyMidiBroker();
    const oldPort = new FakePort();
    const replacement = new FakePort();
    const receiver = new FakePort();
    broker.attach("timbral", "shared", oldPort as unknown as MessagePort, ["receive"]);
    broker.attach("timbral", "shared", replacement as unknown as MessagePort, ["receive"]);
    broker.attach("chopboy", "receiver", receiver as unknown as MessagePort, ["receive"]);
    subscribe(receiver, ["A"]);
    send(replacement, "A", 1, [0x90, 60, 1]);
    expect(oldPort.close).toHaveBeenCalledOnce();
    expect(receiver.sent).toHaveLength(1);
  });
});
