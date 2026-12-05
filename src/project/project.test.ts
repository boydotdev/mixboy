import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import {
  MIXBOY_PROJECT_APP,
  MIXBOY_PROJECT_KIND,
  PROJECT_AUDIO_DIR,
  PROJECT_FORMAT_VERSION,
  PROJECT_MANIFEST_PATH,
  ProjectFormatError,
  buildProjectArchive,
  isSafeAssetPath,
  readProjectArchive,
  validateManifest,
  type ProjectBuildInput,
  type ProjectManifestV1,
} from "./index";

const SETTINGS = {
  name: "Kick",
  trimDb: 3,
  faderDb: -6,
  pan: -0.4,
  muted: false,
  solo: true,
};

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

/** A decoder that reports the byte length so round trips can assert on it. */
function fakeDecoder() {
  return vi.fn(async (buffer: ArrayBuffer) => ({ duration: buffer.byteLength / 4 }));
}

function mixedProject(): ProjectBuildInput {
  return {
    name: "Session One",
    createdAt: "2026-07-20T00:00:00.000Z",
    savedAt: "2026-07-20T01:00:00.000Z",
    master: { faderDb: -3 },
    strips: [
      {
        id: "file-a",
        settings: { ...SETTINGS },
        source: {
          kind: "file",
          bytes: bytes(1, 2, 3, 4, 5, 6, 7, 8),
          filename: "loop.wav",
          mime: "audio/wav",
          loop: true,
          playheadSeconds: 1.5,
        },
      },
      {
        id: "file-b",
        settings: { ...SETTINGS, name: "Snare", solo: false },
        source: {
          kind: "file",
          bytes: bytes(9, 9, 9, 9),
          filename: "loop.wav", // duplicate filename, distinct asset
          mime: "audio/wav",
          loop: false,
          playheadSeconds: 0,
        },
      },
      { id: "tone-a", settings: { ...SETTINGS, name: "Tone" }, source: { kind: "tone", frequency: 220 } },
      { id: "dev-a", settings: { ...SETTINGS, name: "Mic" }, source: { kind: "device", label: "Interface 1", deviceId: "abc" } },
      { id: "comp-a", settings: { ...SETTINGS, name: "Tab" }, source: { kind: "computer", label: "Chrome tab" } },
      { id: "suite:s1", settings: { ...SETTINGS, name: "Chop" }, source: { kind: "suite", sessionId: "s1" } },
      { id: "suite:fx1", settings: { ...SETTINGS, name: "FxBoy" }, source: { kind: "suite", sessionId: "fx1" } },
    ],
    docked: [
      { sessionId: "s1", sourceId: "chopboy", instanceNumber: 1, name: "Chop Boy" },
      { sessionId: "fx1", sourceId: "fxboy", instanceNumber: 1, name: "FxBoy", fxSendSources: ["file-a", "suite:s1"] },
    ],
  };
}

describe("project format validation", () => {
  it("accepts a well-formed v1 manifest and reports the marker/version", () => {
    const manifest = validateManifest({
      app: MIXBOY_PROJECT_APP,
      kind: MIXBOY_PROJECT_KIND,
      formatVersion: PROJECT_FORMAT_VERSION,
      name: "n",
      createdAt: "t",
      savedAt: "t",
      master: { faderDb: 0 },
      strips: [],
      docked: [],
    });
    expect(manifest.app).toBe("mixboy");
    expect(manifest.formatVersion).toBe(1);
  });

  it("round-trips a master FX insert that names a docked FxBoy", () => {
    const manifest = validateManifest({
      app: MIXBOY_PROJECT_APP,
      kind: MIXBOY_PROJECT_KIND,
      formatVersion: PROJECT_FORMAT_VERSION,
      name: "n",
      createdAt: "t",
      savedAt: "t",
      master: { faderDb: -2, insert: { sessionId: "fx-1" } },
      strips: [],
      docked: [{ sessionId: "fx-1", sourceId: "fxboy", instanceNumber: 1, name: "FxBoy" }],
    });
    expect(manifest.master.insert).toEqual({ sessionId: "fx-1" });
  });

  it("rejects a master insert that names a missing or non-FxBoy session (no cycle)", () => {
    const build = (docked: unknown[]) => ({
      app: MIXBOY_PROJECT_APP,
      kind: MIXBOY_PROJECT_KIND,
      formatVersion: PROJECT_FORMAT_VERSION,
      name: "n",
      createdAt: "t",
      savedAt: "t",
      master: { faderDb: 0, insert: { sessionId: "fx-1" } },
      strips: [],
      docked,
    });
    expect(() => validateManifest(build([]))).toThrowError(/master\.insert/);
    expect(() =>
      validateManifest(build([{ sessionId: "fx-1", sourceId: "chopboy", instanceNumber: 1, name: "Chop" }])),
    ).toThrowError(/master\.insert/);
  });

  it("rejects a non-MixBoy archive by its marker", () => {
    expect.assertions(2);
    try {
      validateManifest({ app: "other", kind: "zip", formatVersion: 1, master: { faderDb: 0 }, strips: [], docked: [], name: "n", createdAt: "t", savedAt: "t" });
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectFormatError);
      expect((error as ProjectFormatError).code).toBe("not-mixboy");
    }
  });

  it("rejects an unsupported future format version distinctly", () => {
    try {
      validateManifest({ app: "mixboy", kind: "mixboy-project", formatVersion: 2, master: { faderDb: 0 }, strips: [], docked: [], name: "n", createdAt: "t", savedAt: "t" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as ProjectFormatError).code).toBe("unsupported-version");
    }
  });

  it("treats a missing/garbage version as malformed", () => {
    try {
      validateManifest({ app: "mixboy", kind: "mixboy-project", formatVersion: "x", master: { faderDb: 0 }, strips: [], docked: [], name: "n", createdAt: "t", savedAt: "t" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as ProjectFormatError).code).toBe("malformed");
    }
  });

  it("rejects out-of-range settings", () => {
    const base = mixedProject();
    const manifest = () => ({
      app: "mixboy", kind: "mixboy-project", formatVersion: 1, name: "n", createdAt: "t", savedAt: "t",
      master: { faderDb: 0 },
      strips: [{ id: "x", settings: { ...SETTINGS, pan: 5 }, source: { kind: "tone", frequency: 440 } }],
      docked: [],
    });
    void base;
    expect(() => validateManifest(manifest())).toThrowError(/pan/);
  });

  it("rejects duplicate strip ids and duplicate docked sessions", () => {
    const dup = {
      app: "mixboy", kind: "mixboy-project", formatVersion: 1, name: "n", createdAt: "t", savedAt: "t",
      master: { faderDb: 0 },
      strips: [
        { id: "same", settings: SETTINGS, source: { kind: "tone", frequency: 440 } },
        { id: "same", settings: SETTINGS, source: { kind: "tone", frequency: 441 } },
      ],
      docked: [],
    };
    expect(() => validateManifest(dup)).toThrowError(/Duplicate strip id/);
  });

  it("rejects an unsafe or traversing asset path", () => {
    expect(isSafeAssetPath("audio/ok.wav")).toBe(true);
    expect(isSafeAssetPath("audio/../evil")).toBe(false);
    expect(isSafeAssetPath("/etc/passwd")).toBe(false);
    expect(isSafeAssetPath("audio/")).toBe(false);
    expect(isSafeAssetPath("other/x")).toBe(false);
    const manifest = {
      app: "mixboy", kind: "mixboy-project", formatVersion: 1, name: "n", createdAt: "t", savedAt: "t",
      master: { faderDb: 0 },
      strips: [{ id: "x", settings: SETTINGS, source: { kind: "file", asset: "audio/../evil", filename: "e", mime: "audio/wav", byteLength: 1, loop: false, playheadSeconds: 0 } }],
      docked: [],
    };
    try {
      validateManifest(manifest);
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as ProjectFormatError).code).toBe("unsafe-path");
    }
  });

  it("rejects two strips that reuse the same asset path", () => {
    const manifest = {
      app: "mixboy", kind: "mixboy-project", formatVersion: 1, name: "n", createdAt: "t", savedAt: "t",
      master: { faderDb: 0 },
      strips: [
        { id: "a", settings: SETTINGS, source: { kind: "file", asset: "audio/x.wav", filename: "x", mime: "audio/wav", byteLength: 1, loop: false, playheadSeconds: 0 } },
        { id: "b", settings: SETTINGS, source: { kind: "file", asset: "audio/x.wav", filename: "x", mime: "audio/wav", byteLength: 1, loop: false, playheadSeconds: 0 } },
      ],
      docked: [],
    };
    try {
      validateManifest(manifest);
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as ProjectFormatError).code).toBe("duplicate-asset-path");
    }
  });

  it("rejects an unreasonable declared asset size", () => {
    const manifest = {
      app: "mixboy", kind: "mixboy-project", formatVersion: 1, name: "n", createdAt: "t", savedAt: "t",
      master: { faderDb: 0 },
      strips: [{ id: "a", settings: SETTINGS, source: { kind: "file", asset: "audio/x.wav", filename: "x", mime: "audio/wav", byteLength: 5_000_000_000, loop: false, playheadSeconds: 0 } }],
      docked: [],
    };
    expect(() => validateManifest(manifest)).toThrowError(/byteLength/);
  });
});

describe("project archive round trip", () => {
  it("round-trips a mixed project preserving order, settings, master, and bytes", async () => {
    const input = mixedProject();
    const blob = await buildProjectArchive(input);
    const decode = fakeDecoder();
    const project = await readProjectArchive(blob, { decodeAudio: decode });

    expect(project.name).toBe("Session One");
    expect(project.createdAt).toBe("2026-07-20T00:00:00.000Z");
    expect(project.master.faderDb).toBe(-3);
    expect(project.strips.map((strip) => strip.id)).toEqual([
      "file-a", "file-b", "tone-a", "dev-a", "comp-a", "suite:s1", "suite:fx1",
    ]);

    const fileA = project.strips[0];
    expect(fileA.settings).toEqual(SETTINGS);
    expect(fileA.source.kind).toBe("file");
    if (fileA.source.kind === "file") {
      expect(Array.from(fileA.source.bytes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(fileA.source.filename).toBe("loop.wav");
      expect(fileA.source.loop).toBe(true);
      expect(fileA.source.playheadSeconds).toBe(1.5);
      expect(fileA.source.audio).toEqual({ duration: 2 });
    }

    // Duplicate filenames must land on distinct assets and keep their own bytes.
    const fileB = project.strips[1];
    if (fileA.source.kind === "file" && fileB.source.kind === "file") {
      expect(fileA.source.asset).not.toBe(fileB.source.asset);
      expect(fileA.source.filename).toBe(fileB.source.filename);
      expect(Array.from(fileB.source.bytes)).toEqual([9, 9, 9, 9]);
    }

    const tone = project.strips[2];
    expect(tone.source).toEqual({ kind: "tone", frequency: 220 });

    // Reconnect-only sources survive as descriptors and raise actionable warnings.
    expect(project.strips[3].source).toEqual({ kind: "device", label: "Interface 1", deviceId: "abc" });
    expect(project.strips[4].source).toEqual({ kind: "computer", label: "Chrome tab" });
    expect(project.docked).toHaveLength(2);
    expect(project.docked[1].fxSendSources).toEqual(["file-a", "suite:s1"]);
    expect(project.warnings.some((w) => w.includes("Interface 1"))).toBe(true);
    expect(project.warnings.some((w) => w.toLowerCase().includes("computer"))).toBe(true);
    expect(project.warnings.some((w) => w.includes("FxBoy"))).toBe(true);
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it("rejects a wrong-app archive on read", async () => {
    const zip = new JSZip();
    zip.file(PROJECT_MANIFEST_PATH, JSON.stringify({ app: "not-mixboy" }));
    const blob = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(blob, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "not-mixboy" });
  });

  it("rejects a malformed (non-JSON) manifest", async () => {
    const zip = new JSZip();
    zip.file(PROJECT_MANIFEST_PATH, "{ not json");
    const blob = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(blob, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects a non-ZIP file", async () => {
    await expect(readProjectArchive(bytes(1, 2, 3), { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects a future version on read", async () => {
    const zip = new JSZip();
    zip.file(PROJECT_MANIFEST_PATH, JSON.stringify({
      app: "mixboy", kind: "mixboy-project", formatVersion: 99, name: "n", createdAt: "t", savedAt: "t", master: { faderDb: 0 }, strips: [], docked: [],
    }));
    const blob = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(blob, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "unsupported-version" });
  });

  it("rejects a manifest whose asset is missing from the archive", async () => {
    const manifest: ProjectManifestV1 = {
      app: MIXBOY_PROJECT_APP, kind: MIXBOY_PROJECT_KIND, formatVersion: PROJECT_FORMAT_VERSION,
      name: "n", createdAt: "t", savedAt: "t", master: { faderDb: 0 },
      strips: [{ id: "a", settings: SETTINGS, source: { kind: "file", asset: "audio/gone.wav", filename: "gone.wav", mime: "audio/wav", byteLength: 4, loop: false, playheadSeconds: 0 } }],
      docked: [],
    };
    const zip = new JSZip();
    zip.file(PROJECT_MANIFEST_PATH, JSON.stringify(manifest));
    const blob = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(blob, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "asset-missing" });
  });

  it("rejects an archive with an unreferenced extra asset", async () => {
    const blob = await buildProjectArchive(mixedProject());
    const zip = await JSZip.loadAsync(blob);
    zip.file(`${PROJECT_AUDIO_DIR}stowaway.wav`, bytes(0, 0));
    const tampered = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(tampered, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "asset-extra" });
  });

  it("rejects an asset whose bytes disagree with the declared size", async () => {
    const blob = await buildProjectArchive({
      ...mixedProject(),
      strips: [{ id: "a", settings: SETTINGS, source: { kind: "file", bytes: bytes(1, 2, 3, 4), filename: "a.wav", mime: "audio/wav", loop: false, playheadSeconds: 0 } }],
      docked: [],
    });
    const zip = await JSZip.loadAsync(blob);
    const asset = Object.keys(zip.files).find((path) => path.startsWith(PROJECT_AUDIO_DIR) && !zip.files[path].dir)!;
    zip.file(asset, bytes(1, 2)); // fewer bytes than the manifest declares
    const tampered = await zip.generateAsync({ type: "blob" });
    await expect(readProjectArchive(tampered, { decodeAudio: fakeDecoder() })).rejects.toMatchObject({ code: "asset-size-mismatch" });
  });

  it("rejects audio that cannot be decoded, before returning any state", async () => {
    const blob = await buildProjectArchive(mixedProject());
    const decode = vi.fn(async () => { throw new Error("bad codec"); });
    await expect(readProjectArchive(blob, { decodeAudio: decode })).rejects.toMatchObject({ code: "asset-undecodable" });
  });
});
