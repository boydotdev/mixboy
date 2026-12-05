import { MAX_FADER_DB, MIN_FADER_DB, type ChannelSettings, type SourceKind } from "../audio/mixer";

/**
 * The MixBoy portable project format (v1).
 *
 * A project is a ZIP archive holding a strict JSON manifest ({@link PROJECT_MANIFEST_PATH})
 * plus the original, un-re-encoded input bytes of every file source under
 * {@link PROJECT_AUDIO_DIR}. This module owns the schema and its pure validation;
 * archive assembly and reading live in `archive.ts`. Nothing here touches the DOM,
 * Web Audio, or JSZip, so it can be reasoned about and unit-tested in isolation.
 *
 * Design guarantees:
 *  - An unambiguous app marker ({@link MIXBOY_PROJECT_APP}/{@link MIXBOY_PROJECT_KIND})
 *    so a stray ZIP is never mistaken for a MixBoy project.
 *  - A numeric {@link PROJECT_FORMAT_VERSION} that is forward-migration friendly:
 *    unknown *future* integer versions are rejected distinctly from malformed input,
 *    leaving room for a v2 reader to branch on the number.
 *  - Never stores a MediaStream, permission, meter, wake lock, DIM, output sink,
 *    active recording, or any cross-origin tool-internal state — device/computer
 *    sources persist only as origin-safe reconnect descriptors.
 */

export const MIXBOY_PROJECT_APP = "mixboy" as const;
export const MIXBOY_PROJECT_KIND = "mixboy-project" as const;
export const PROJECT_FORMAT_VERSION = 1 as const;

export const PROJECT_MANIFEST_PATH = "mixboy.json";
export const PROJECT_AUDIO_DIR = "audio/";
export const PROJECT_FILE_EXTENSION = ".mixboy";

/** Guard rails against absurd declared sizes and strip counts. */
export const MAX_ASSET_BYTES = 512 * 1024 * 1024; // 512 MiB per source
export const MAX_TOTAL_ASSET_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB across all sources
export const MAX_STRIP_COUNT = 512;
export const MAX_DOCKED_COUNT = 256;
export const MAX_NAME_LENGTH = 256;
export const MAX_FREQUENCY_HZ = 192_000;

/**
 * The registered Boy suite source ids. Mirrors `SUITE_SOURCES` in `audio/bridge.ts`;
 * kept as a standalone list so the format module carries no bridge/DOM dependency.
 */
export const PROJECT_SUITE_SOURCE_IDS = [
  "chopboy",
  "kitboy",
  "timbral",
  "chordboy",
  "fxboy",
] as const;
export type ProjectSuiteSourceId = (typeof PROJECT_SUITE_SOURCE_IDS)[number];

export type ProjectChannelSettings = ChannelSettings;

export interface FileSourceDescriptor {
  kind: "file";
  /** Archive-relative path of the original bytes, always under {@link PROJECT_AUDIO_DIR}. */
  asset: string;
  /** Original input filename (may collide across strips; the asset path never does). */
  filename: string;
  mime: string;
  /** Declared byte length; validated against the actual asset on read. */
  byteLength: number;
  loop: boolean;
  playheadSeconds: number;
}

export interface ToneSourceDescriptor {
  kind: "tone";
  frequency: number;
}

/** Device/computer sources persist as reconnect hints only — never a stream. */
export interface DeviceSourceDescriptor {
  kind: "device";
  label: string;
  /** Origin-scoped deviceId, if the app captured one; a hint for a later gesture. */
  deviceId?: string;
}

export interface ComputerSourceDescriptor {
  kind: "computer";
  label: string;
}

export interface SuiteSourceDescriptor {
  kind: "suite";
  /** Stable session id; the matching {@link ProjectDockedV1} carries the rest. */
  sessionId: string;
}

export type SourceDescriptor =
  | FileSourceDescriptor
  | ToneSourceDescriptor
  | DeviceSourceDescriptor
  | ComputerSourceDescriptor
  | SuiteSourceDescriptor;

export interface ProjectStripV1 {
  /** Stable channel id, preserved across save/load. */
  id: string;
  settings: ProjectChannelSettings;
  source: SourceDescriptor;
}

export interface ProjectDockedV1 {
  sessionId: string;
  sourceId: ProjectSuiteSourceId;
  instanceNumber: number;
  name: string;
  /** FxBoy only: stable strip ids selected as its pre-fader send sources. */
  fxSendSources?: string[];
}

/**
 * The docked FxBoy chosen as the master-bus insert — reconnect intent only. It
 * names a session id (never a stream or any cross-origin audio); the insert is
 * restored as disconnected until that exact FxBoy redocks. Persisting it never
 * claims protected audio was live.
 */
export interface MasterInsertDescriptor {
  sessionId: string;
}

export interface ProjectMasterV1 {
  faderDb: number;
  insert?: MasterInsertDescriptor;
}

export interface ProjectManifestV1 {
  app: typeof MIXBOY_PROJECT_APP;
  kind: typeof MIXBOY_PROJECT_KIND;
  formatVersion: typeof PROJECT_FORMAT_VERSION;
  name: string;
  createdAt: string;
  savedAt: string;
  master: ProjectMasterV1;
  strips: ProjectStripV1[];
  docked: ProjectDockedV1[];
}

export type ProjectErrorCode =
  | "malformed"
  | "not-mixboy"
  | "unsupported-version"
  | "invalid-field"
  | "duplicate-id"
  | "unsafe-path"
  | "duplicate-asset-path"
  | "asset-missing"
  | "asset-extra"
  | "asset-size-mismatch"
  | "asset-undecodable";

export class ProjectFormatError extends Error {
  readonly code: ProjectErrorCode;
  constructor(code: ProjectErrorCode, message: string) {
    super(message);
    this.name = "ProjectFormatError";
    this.code = code;
  }
}

function fail(code: ProjectErrorCode, message: string): never {
  throw new ProjectFormatError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string, maxLength = MAX_NAME_LENGTH): string {
  if (typeof value !== "string") fail("invalid-field", `${field} must be a string.`);
  if (value.length > maxLength) fail("invalid-field", `${field} is longer than ${maxLength} characters.`);
  return value;
}

function requireFinite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("invalid-field", `${field} must be a finite number.`);
  }
  return value;
}

function requireRange(value: unknown, field: string, min: number, max: number): number {
  const number = requireFinite(value, field);
  if (number < min || number > max) fail("invalid-field", `${field} must be between ${min} and ${max}.`);
  return number;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") fail("invalid-field", `${field} must be a boolean.`);
  return value;
}

/**
 * An archive path is safe only when it lives directly under `audio/`, with no
 * traversal, absolute roots, backslashes, empty segments, or control characters.
 */
export function isSafeAssetPath(path: unknown): path is string {
  if (typeof path !== "string" || !path.startsWith(PROJECT_AUDIO_DIR)) return false;
  if (path.length > 1024 || path.includes("\\") || path.includes("\0")) return false;
  const rest = path.slice(PROJECT_AUDIO_DIR.length);
  if (!rest || rest.startsWith("/")) return false;
  const segments = rest.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function validateSettings(value: unknown, field: string): ProjectChannelSettings {
  if (!isRecord(value)) fail("invalid-field", `${field} must be an object.`);
  return {
    name: requireString(value.name, `${field}.name`),
    trimDb: requireRange(value.trimDb, `${field}.trimDb`, -18, 18),
    faderDb: requireRange(value.faderDb, `${field}.faderDb`, MIN_FADER_DB, MAX_FADER_DB),
    pan: requireRange(value.pan, `${field}.pan`, -1, 1),
    muted: requireBoolean(value.muted, `${field}.muted`),
    solo: requireBoolean(value.solo, `${field}.solo`),
  };
}

function validateSource(value: unknown, field: string): SourceDescriptor {
  if (!isRecord(value)) fail("invalid-field", `${field} must be an object.`);
  const kind = value.kind;
  switch (kind) {
    case "file": {
      if (!isSafeAssetPath(value.asset)) {
        fail("unsafe-path", `${field}.asset "${String(value.asset)}" is not a safe audio/ path.`);
      }
      const byteLength = requireFinite(value.byteLength, `${field}.byteLength`);
      if (!Number.isInteger(byteLength) || byteLength < 0) {
        fail("invalid-field", `${field}.byteLength must be a non-negative integer.`);
      }
      if (byteLength > MAX_ASSET_BYTES) {
        fail("invalid-field", `${field}.byteLength ${byteLength} exceeds the ${MAX_ASSET_BYTES}-byte limit.`);
      }
      const playheadSeconds = requireFinite(value.playheadSeconds, `${field}.playheadSeconds`);
      if (playheadSeconds < 0) fail("invalid-field", `${field}.playheadSeconds must be >= 0.`);
      return {
        kind: "file",
        asset: value.asset,
        filename: requireString(value.filename, `${field}.filename`),
        mime: requireString(value.mime, `${field}.mime`),
        byteLength,
        loop: requireBoolean(value.loop, `${field}.loop`),
        playheadSeconds,
      };
    }
    case "tone": {
      const frequency = requireFinite(value.frequency, `${field}.frequency`);
      if (frequency <= 0 || frequency > MAX_FREQUENCY_HZ) {
        fail("invalid-field", `${field}.frequency must be between 0 and ${MAX_FREQUENCY_HZ} Hz.`);
      }
      return { kind: "tone", frequency };
    }
    case "device": {
      const descriptor: DeviceSourceDescriptor = { kind: "device", label: requireString(value.label, `${field}.label`) };
      if (value.deviceId !== undefined) descriptor.deviceId = requireString(value.deviceId, `${field}.deviceId`);
      return descriptor;
    }
    case "computer":
      return { kind: "computer", label: requireString(value.label, `${field}.label`) };
    case "suite":
      return { kind: "suite", sessionId: requireString(value.sessionId, `${field}.sessionId`) };
    default:
      fail("invalid-field", `${field}.kind "${String(kind)}" is not a known source kind.`);
  }
}

function validateStrip(value: unknown, index: number): ProjectStripV1 {
  const field = `strips[${index}]`;
  if (!isRecord(value)) fail("invalid-field", `${field} must be an object.`);
  return {
    id: requireString(value.id, `${field}.id`),
    settings: validateSettings(value.settings, `${field}.settings`),
    source: validateSource(value.source, `${field}.source`),
  };
}

function validateDocked(value: unknown, index: number): ProjectDockedV1 {
  const field = `docked[${index}]`;
  if (!isRecord(value)) fail("invalid-field", `${field} must be an object.`);
  const sourceId = value.sourceId;
  if (typeof sourceId !== "string" || !PROJECT_SUITE_SOURCE_IDS.includes(sourceId as ProjectSuiteSourceId)) {
    fail("invalid-field", `${field}.sourceId "${String(sourceId)}" is not a known suite source.`);
  }
  const instanceNumber = requireFinite(value.instanceNumber, `${field}.instanceNumber`);
  if (!Number.isInteger(instanceNumber) || instanceNumber < 1) {
    fail("invalid-field", `${field}.instanceNumber must be a positive integer.`);
  }
  const docked: ProjectDockedV1 = {
    sessionId: requireString(value.sessionId, `${field}.sessionId`),
    sourceId: sourceId as ProjectSuiteSourceId,
    instanceNumber,
    name: requireString(value.name, `${field}.name`),
  };
  if (value.fxSendSources !== undefined) {
    if (!Array.isArray(value.fxSendSources)) fail("invalid-field", `${field}.fxSendSources must be an array.`);
    docked.fxSendSources = value.fxSendSources.map((id, i) =>
      requireString(id, `${field}.fxSendSources[${i}]`),
    );
  }
  return docked;
}

/**
 * Parse and strictly validate an already-JSON-decoded manifest value. Throws a
 * {@link ProjectFormatError} whose `code` distinguishes a non-MixBoy archive, an
 * unsupported future version, and every flavour of malformed/invalid field.
 */
export function validateManifest(value: unknown): ProjectManifestV1 {
  if (!isRecord(value)) fail("malformed", "The project manifest is not an object.");

  if (value.app !== MIXBOY_PROJECT_APP || value.kind !== MIXBOY_PROJECT_KIND) {
    fail("not-mixboy", "This archive is not a MixBoy project.");
  }

  const version = value.formatVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    fail("malformed", "The project format version is missing or malformed.");
  }
  if (version !== PROJECT_FORMAT_VERSION) {
    fail(
      "unsupported-version",
      `This project uses format version ${version}; this build supports version ${PROJECT_FORMAT_VERSION}.`,
    );
  }

  if (!isRecord(value.master)) fail("invalid-field", "master must be an object.");
  const master: ProjectMasterV1 = {
    faderDb: requireRange(value.master.faderDb, "master.faderDb", MIN_FADER_DB, MAX_FADER_DB),
  };
  if (value.master.insert !== undefined) {
    if (!isRecord(value.master.insert)) fail("invalid-field", "master.insert must be an object.");
    master.insert = { sessionId: requireString(value.master.insert.sessionId, "master.insert.sessionId") };
  }

  if (!Array.isArray(value.strips)) fail("invalid-field", "strips must be an array.");
  if (value.strips.length > MAX_STRIP_COUNT) fail("invalid-field", `A project may not exceed ${MAX_STRIP_COUNT} strips.`);
  const strips = value.strips.map((strip, index) => validateStrip(strip, index));

  if (!Array.isArray(value.docked)) fail("invalid-field", "docked must be an array.");
  if (value.docked.length > MAX_DOCKED_COUNT) fail("invalid-field", `A project may not exceed ${MAX_DOCKED_COUNT} docked tools.`);
  const docked = value.docked.map((entry, index) => validateDocked(entry, index));

  // Stable ids must be unique across strips, and across docked sessions.
  const stripIds = new Set<string>();
  for (const strip of strips) {
    if (stripIds.has(strip.id)) fail("duplicate-id", `Duplicate strip id "${strip.id}".`);
    stripIds.add(strip.id);
  }
  const sessionIds = new Set<string>();
  for (const entry of docked) {
    if (sessionIds.has(entry.sessionId)) fail("duplicate-id", `Duplicate docked session id "${entry.sessionId}".`);
    sessionIds.add(entry.sessionId);
  }

  // The master insert may only name a docked FxBoy — never a return that could
  // cycle, and never a session the archive does not otherwise carry.
  if (master.insert) {
    const target = docked.find((entry) => entry.sessionId === master.insert!.sessionId);
    if (!target || target.sourceId !== "fxboy") {
      fail("invalid-field", `master.insert.sessionId "${master.insert.sessionId}" must reference a docked FxBoy.`);
    }
  }

  // Two file sources may share a filename, but never an archive asset path.
  const assetPaths = new Set<string>();
  for (const strip of strips) {
    if (strip.source.kind !== "file") continue;
    if (assetPaths.has(strip.source.asset)) {
      fail("duplicate-asset-path", `Two strips reference the same asset "${strip.source.asset}".`);
    }
    assetPaths.add(strip.source.asset);
  }

  return {
    app: MIXBOY_PROJECT_APP,
    kind: MIXBOY_PROJECT_KIND,
    formatVersion: PROJECT_FORMAT_VERSION,
    name: requireString(value.name, "name"),
    createdAt: requireString(value.createdAt, "createdAt"),
    savedAt: requireString(value.savedAt, "savedAt"),
    master,
    strips,
    docked,
  };
}

/** Every archive asset path referenced by a validated manifest, in strip order. */
export function referencedAssetPaths(manifest: ProjectManifestV1): string[] {
  return manifest.strips
    .filter((strip): strip is ProjectStripV1 & { source: FileSourceDescriptor } => strip.source.kind === "file")
    .map((strip) => strip.source.asset);
}

export type ReconnectKind = Extract<SourceKind, "device" | "computer" | "suite">;
