import { describe, expect, it } from "vitest";
import type { ChannelSnapshot, FileSourceData } from "../audio/mixer";
import { captureProjectInput, type CaptureMixer } from "./capture";

function snapshot(overrides: Partial<ChannelSnapshot> & Pick<ChannelSnapshot, "id" | "kind">): ChannelSnapshot {
  return {
    name: overrides.name ?? overrides.id,
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    muted: false,
    solo: false,
    status: "live",
    ...overrides,
  };
}

describe("captureProjectInput", () => {
  it("captures order, settings, master, and discriminated descriptors from a mixer", () => {
    const fileDeck: FileSourceData = {
      filename: "kick.wav",
      mime: "audio/wav",
      bytes: new Uint8Array([1, 2, 3, 4]).buffer,
      loop: true,
      playheadSeconds: 0.75,
    };
    const mixer: CaptureMixer = {
      getMasterDb: () => -4,
      getSnapshots: () => [
        snapshot({ id: "f1", kind: "file", name: "Kick", faderDb: -3, pan: -0.5 }),
        snapshot({ id: "t1", kind: "tone", name: "Tone" }),
        snapshot({ id: "d1", kind: "device", name: "Mic" }),
        snapshot({ id: "c1", kind: "computer", name: "Tab" }),
        snapshot({ id: "suite:s1", kind: "suite", name: "Chop" }),
      ],
      getFileSource: (id) => (id === "f1" ? fileDeck : undefined),
      getToneFrequency: (id) => (id === "t1" ? 261.6 : undefined),
    };

    const input = captureProjectInput(mixer, {
      name: "Take 1",
      createdAt: "2026-07-20T00:00:00.000Z",
      savedAt: "2026-07-20T00:05:00.000Z",
      docked: [{ sessionId: "s1", sourceId: "chopboy", instanceNumber: 1, name: "Chop Boy" }],
    });

    expect(input.master).toEqual({ faderDb: -4 });
    expect(input.strips.map((s) => s.id)).toEqual(["f1", "t1", "d1", "c1", "suite:s1"]);
    expect(input.strips[0].settings).toMatchObject({ name: "Kick", faderDb: -3, pan: -0.5 });
    expect(input.strips[0].source).toEqual({
      kind: "file",
      bytes: fileDeck.bytes,
      filename: "kick.wav",
      mime: "audio/wav",
      loop: true,
      playheadSeconds: 0.75,
    });
    expect(input.strips[1].source).toEqual({ kind: "tone", frequency: 261.6 });
    expect(input.strips[2].source).toEqual({ kind: "device", label: "Mic" });
    expect(input.strips[3].source).toEqual({ kind: "computer", label: "Tab" });
    expect(input.strips[4].source).toEqual({ kind: "suite", sessionId: "s1" });
    expect(input.docked).toHaveLength(1);
  });

  it("captures a master insert only when it names a docked FxBoy", () => {
    const mixer: CaptureMixer = {
      getMasterDb: () => 0,
      getSnapshots: () => [snapshot({ id: "suite:fx1", kind: "suite", name: "FxBoy" })],
      getFileSource: () => undefined,
      getToneFrequency: () => undefined,
    };
    const docked = [{ sessionId: "fx1", sourceId: "fxboy" as const, instanceNumber: 1, name: "FxBoy" }];

    const withInsert = captureProjectInput(mixer, {
      name: "n", createdAt: "t", savedAt: "t", docked, masterInsert: "fx1",
    });
    expect(withInsert.master).toEqual({ faderDb: 0, insert: { sessionId: "fx1" } });

    // A stale insert id that isn't a docked FxBoy is never persisted.
    const stale = captureProjectInput(mixer, {
      name: "n", createdAt: "t", savedAt: "t", docked, masterInsert: "ghost",
    });
    expect(stale.master).toEqual({ faderDb: 0 });

    const off = captureProjectInput(mixer, {
      name: "n", createdAt: "t", savedAt: "t", docked, masterInsert: null,
    });
    expect(off.master).toEqual({ faderDb: 0 });
  });

  it("drops a file strip whose deck bytes are unavailable", () => {
    const mixer: CaptureMixer = {
      getMasterDb: () => 0,
      getSnapshots: () => [snapshot({ id: "f1", kind: "file" })],
      getFileSource: () => undefined,
      getToneFrequency: () => undefined,
    };
    expect(captureProjectInput(mixer, { name: "n", createdAt: "t", savedAt: "t", docked: [] }).strips).toHaveLength(0);
  });
});
