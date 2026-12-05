import { describe, expect, it, vi } from "vitest";
import { MixBoyTransport, clampTransportBpm } from "./transport";

describe("MixBoyTransport", () => {
  it("makes play, stop, and destroy idempotent", () => {
    const scheduler = { setInterval: vi.fn(() => 7), clearInterval: vi.fn() };
    const states = vi.fn();
    const transport = new MixBoyTransport(120, states, vi.fn(), () => 100, scheduler);
    transport.play();
    transport.play();
    expect(scheduler.setInterval).toHaveBeenCalledOnce();
    expect(states).toHaveBeenCalledOnce();
    transport.stop();
    transport.stop();
    transport.destroy();
    expect(scheduler.clearInterval).toHaveBeenCalledOnce();
    expect(states).toHaveBeenCalledTimes(2);
  });

  it("clamps tempo and preserves musical position across tempo changes", () => {
    let now = 1_000;
    let tick: (() => void) | undefined;
    const states = vi.fn();
    const pulses = vi.fn();
    const scheduler = {
      setInterval: vi.fn((callback: () => void) => { tick = callback; return 1; }),
      clearInterval: vi.fn(),
    };
    const transport = new MixBoyTransport(120, states, pulses, () => now, scheduler);

    expect(clampTransportBpm(12)).toBe(30);
    expect(clampTransportBpm(999)).toBe(300);
    transport.play();
    expect(pulses).toHaveBeenCalledWith({ pulse: 0, at: 1_000 });
    now = 2_000;
    expect(transport.snapshot().positionBeats).toBeCloseTo(2);
    transport.setBpm(60);
    now = 3_000;
    expect(transport.snapshot().positionBeats).toBeCloseTo(3);
    tick?.();
    expect(states).toHaveBeenLastCalledWith(expect.objectContaining({ playing: true, bpm: 60, revision: 2 }));
    transport.stop();
    expect(scheduler.clearInterval).toHaveBeenCalledOnce();
    expect(transport.snapshot()).toMatchObject({ playing: false, bpm: 60, positionBeats: 3, revision: 3 });
  });

  it("emits exactly 24 MIDI clock pulses per beat at steady cadence", () => {
    let now = 0;
    let tick: () => void = () => undefined;
    const pulses: Array<{ pulse: number; at: number }> = [];
    const transport = new MixBoyTransport(
      120,
      vi.fn(),
      (pulse) => pulses.push(pulse),
      () => now,
      { setInterval: (callback) => { tick = callback; return 1; }, clearInterval: vi.fn() },
    );
    transport.play();
    for (now = 5; now <= 1_000; now += 5) tick();
    expect(pulses.filter(({ at }) => at >= 0 && at < 1_000)).toHaveLength(48);
    expect(pulses.slice(0, 4).map(({ at }) => at)).toEqual([
      0,
      60_000 / (120 * 24),
      2 * 60_000 / (120 * 24),
      3 * 60_000 / (120 * 24),
    ]);
  });

  it("bounds catch-up after a suspended tab instead of flooding stale clocks", () => {
    let now = 0;
    let tick: () => void = () => undefined;
    const pulses = vi.fn();
    const transport = new MixBoyTransport(
      120,
      vi.fn(),
      pulses,
      () => now,
      { setInterval: (callback) => { tick = callback; return 1; }, clearInterval: vi.fn() },
    );
    transport.play();
    const beforeSleep = pulses.mock.calls.length;
    now = 90_000;
    tick();
    expect(pulses.mock.calls.length - beforeSleep).toBeLessThanOrEqual(8);
    const afterResume = pulses.mock.calls.length;
    now += 20;
    tick();
    expect(pulses.mock.calls.length - afterResume).toBeLessThanOrEqual(4);
  });
});
