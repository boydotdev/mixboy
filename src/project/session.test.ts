import { describe, expect, it } from "vitest";
import type { PreparedStrip } from "./archive";
import type { ProjectChannelSettings, ProjectDockedV1 } from "./format";
import {
  DEFAULT_PROJECT_NAME,
  buildDockedManifest,
  fxInputsFromDocked,
  mutationMarksDirty,
  projectDownloadName,
  reconnectPlaceholders,
  sanitizeProjectName,
  type DockedLike,
} from "./session";

const SETTINGS: ProjectChannelSettings = {
  name: "Strip",
  trimDb: 0,
  faderDb: 0,
  pan: 0,
  muted: false,
  solo: false,
};

describe("dirty rules", () => {
  it("marks authoritative content edits dirty", () => {
    for (const mutation of ["add-source", "remove-source", "settings", "master", "dock", "fx", "name"] as const) {
      expect(mutationMarksDirty(mutation)).toBe(true);
    }
  });

  it("never marks meter, status, transport, load, or save dirty", () => {
    for (const mutation of ["meter", "status", "transport", "load", "save"] as const) {
      expect(mutationMarksDirty(mutation)).toBe(false);
    }
  });
});

describe("sanitizeProjectName", () => {
  it("trims, collapses whitespace, and keeps readable names", () => {
    expect(sanitizeProjectName("  Live   Set  ")).toBe("Live Set");
  });

  it("strips control characters", () => {
    const raw = `A${String.fromCharCode(1)}B${String.fromCharCode(9)}C${String.fromCharCode(127)}D`;
    expect(sanitizeProjectName(raw)).toBe("A B C D");
  });

  it("falls back to a default for empty or whitespace names", () => {
    expect(sanitizeProjectName("")).toBe(DEFAULT_PROJECT_NAME);
    expect(sanitizeProjectName("   ")).toBe(DEFAULT_PROJECT_NAME);
  });

  it("clamps absurdly long names", () => {
    expect(sanitizeProjectName("x".repeat(1000)).length).toBe(256);
  });
});

describe("projectDownloadName", () => {
  it("produces a safe .mixboy filename", () => {
    expect(projectDownloadName("My Rough Mix")).toBe("My-Rough-Mix.mixboy");
  });

  it("drops path traversal and unsafe characters", () => {
    expect(projectDownloadName("../../etc/passwd")).toBe("etcpasswd.mixboy");
    expect(projectDownloadName("a/b\\c:d*e?f")).toBe("abcdef.mixboy");
  });

  it("never emits a dotfile or empty stem", () => {
    expect(projectDownloadName("...")).toBe("mixboy-project.mixboy");
    expect(projectDownloadName("@@@")).toBe("mixboy-project.mixboy");
  });
});

describe("buildDockedManifest", () => {
  const docked: DockedLike[] = [
    { config: { id: "chopboy" }, sessionId: "s1", instanceNumber: 1, name: "Chop Boy" },
    { config: { id: "fxboy" }, sessionId: "s2", instanceNumber: 1, name: "FxBoy" },
    { config: { id: "not-a-tool" }, sessionId: "s3", instanceNumber: 1, name: "Mystery" },
  ];

  it("keeps order, attaches FxBoy send sources, and drops unknown tools", () => {
    const manifest = buildDockedManifest(docked, { s2: ["suite:s1", "file-1"] });
    expect(manifest.map((entry) => entry.sessionId)).toEqual(["s1", "s2"]);
    expect(manifest[0].fxSendSources).toBeUndefined();
    expect(manifest[1].fxSendSources).toEqual(["suite:s1", "file-1"]);
  });

  it("gives an FxBoy copy an empty selection when it routes nothing", () => {
    const manifest = buildDockedManifest([docked[1]], {});
    expect(manifest[0].fxSendSources).toEqual([]);
  });
});

describe("fxInputsFromDocked", () => {
  it("rebuilds only FxBoy selections keyed by session", () => {
    const manifest: ProjectDockedV1[] = [
      { sessionId: "s1", sourceId: "chopboy", instanceNumber: 1, name: "Chop" },
      { sessionId: "s2", sourceId: "fxboy", instanceNumber: 1, name: "FxBoy", fxSendSources: ["file-1"] },
      { sessionId: "s3", sourceId: "fxboy", instanceNumber: 2, name: "FxBoy 2" },
    ];
    expect(fxInputsFromDocked(manifest)).toEqual({ s2: ["file-1"], s3: [] });
  });
});

describe("reconnectPlaceholders", () => {
  it("extracts device/computer hints and ignores file, tone, and suite", () => {
    const strips: PreparedStrip<null>[] = [
      { id: "file-1", settings: SETTINGS, source: { kind: "file", asset: "audio/1.wav", filename: "a.wav", mime: "audio/wav", byteLength: 4, loop: false, playheadSeconds: 0, bytes: new Uint8Array(4), audio: null } },
      { id: "dev-1", settings: SETTINGS, source: { kind: "device", label: "Scarlett", deviceId: "dev-abc" } },
      { id: "comp-1", settings: SETTINGS, source: { kind: "computer", label: "Ableton tab" } },
      { id: "tone-1", settings: SETTINGS, source: { kind: "tone", frequency: 440 } },
      { id: "suite:s1", settings: SETTINGS, source: { kind: "suite", sessionId: "s1" } },
    ];
    const map = reconnectPlaceholders(strips);
    expect(Object.keys(map)).toEqual(["dev-1", "comp-1"]);
    expect(map["dev-1"]).toEqual({ channelId: "dev-1", kind: "device", label: "Scarlett", deviceId: "dev-abc" });
    expect(map["comp-1"]).toEqual({ channelId: "comp-1", kind: "computer", label: "Ableton tab" });
  });

  it("omits an absent deviceId hint", () => {
    const strips: PreparedStrip<null>[] = [
      { id: "dev-2", settings: SETTINGS, source: { kind: "device", label: "Default mic" } },
    ];
    expect(reconnectPlaceholders(strips)["dev-2"]).toEqual({ channelId: "dev-2", kind: "device", label: "Default mic" });
  });
});
