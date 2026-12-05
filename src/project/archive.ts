import JSZip from "jszip";
import {
  MAX_ASSET_BYTES,
  MAX_TOTAL_ASSET_BYTES,
  MIXBOY_PROJECT_APP,
  MIXBOY_PROJECT_KIND,
  PROJECT_AUDIO_DIR,
  PROJECT_FORMAT_VERSION,
  PROJECT_MANIFEST_PATH,
  ProjectFormatError,
  referencedAssetPaths,
  validateManifest,
  type ComputerSourceDescriptor,
  type DeviceSourceDescriptor,
  type FileSourceDescriptor,
  type ProjectChannelSettings,
  type ProjectDockedV1,
  type ProjectManifestV1,
  type ProjectMasterV1,
  type SuiteSourceDescriptor,
  type ToneSourceDescriptor,
} from "./format";

/**
 * Archive assembly and reading for the MixBoy project format. This is the only
 * module that touches JSZip. Build takes original source bytes and produces a
 * ZIP Blob; read parses, structurally validates, and *preflights* the archive —
 * decoding and validating every embedded audio asset — before returning a typed,
 * ready-to-restore state. Because read completes all decoding up front, a caller
 * can safely tear down a live mixer only after it resolves.
 */

/** A file source at build time: its original bytes plus deck metadata. */
export interface FileSourceInput {
  kind: "file";
  bytes: ArrayBuffer | Uint8Array;
  filename: string;
  mime: string;
  loop: boolean;
  playheadSeconds: number;
}

export type StripSourceInput =
  | FileSourceInput
  | ToneSourceDescriptor
  | DeviceSourceDescriptor
  | ComputerSourceDescriptor
  | SuiteSourceDescriptor;

export interface ProjectStripInput {
  id: string;
  settings: ProjectChannelSettings;
  source: StripSourceInput;
}

export interface ProjectBuildInput {
  name: string;
  createdAt: string;
  savedAt: string;
  master: ProjectMasterV1;
  strips: ProjectStripInput[];
  docked: ProjectDockedV1[];
}

function toUint8(bytes: ArrayBuffer | Uint8Array): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/** Reduce an original filename to a safe archive segment (path parts stripped). */
function safeAssetSegment(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "audio";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return cleaned || "audio";
}

/**
 * Assemble a project archive. File sources are stored as their original,
 * un-re-encoded bytes under `audio/`; duplicate filenames get distinct,
 * index-prefixed asset paths. The manifest is validated before packing so a
 * caller can never emit an unreadable project.
 */
export async function buildProjectArchive(input: ProjectBuildInput): Promise<Blob> {
  const zip = new JSZip();
  const audioDir = zip.folder(PROJECT_AUDIO_DIR.replace(/\/$/, ""));
  if (!audioDir) throw new Error("Could not create the archive audio folder.");

  let fileIndex = 0;
  const strips = input.strips.map((strip) => {
    if (strip.source.kind !== "file") {
      return { id: strip.id, settings: strip.settings, source: strip.source };
    }
    fileIndex += 1;
    const bytes = toUint8(strip.source.bytes);
    const asset = `${PROJECT_AUDIO_DIR}${String(fileIndex).padStart(4, "0")}-${safeAssetSegment(strip.source.filename)}`;
    audioDir.file(asset.slice(PROJECT_AUDIO_DIR.length), bytes);
    const source: FileSourceDescriptor = {
      kind: "file",
      asset,
      filename: strip.source.filename,
      mime: strip.source.mime,
      byteLength: bytes.byteLength,
      loop: strip.source.loop,
      playheadSeconds: strip.source.playheadSeconds,
    };
    return { id: strip.id, settings: strip.settings, source };
  });

  const manifest: ProjectManifestV1 = {
    app: MIXBOY_PROJECT_APP,
    kind: MIXBOY_PROJECT_KIND,
    formatVersion: PROJECT_FORMAT_VERSION,
    name: input.name,
    createdAt: input.createdAt,
    savedAt: input.savedAt,
    master: input.master,
    strips,
    docked: input.docked,
  };
  // Validate the manifest we are about to write, so build never emits garbage.
  validateManifest(manifest);
  zip.file(PROJECT_MANIFEST_PATH, JSON.stringify(manifest, null, 2));

  return zip.generateAsync({
    type: "blob",
    mimeType: "application/zip",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
}

/** A decoder supplied by the caller (e.g. `AudioContext.decodeAudioData`). */
export type AudioDecoder<TAudio> = (
  bytes: ArrayBuffer,
  meta: { filename: string; mime: string },
) => Promise<TAudio> | TAudio;

export interface PreparedFileSource<TAudio> extends FileSourceDescriptor {
  /** The original bytes, verified to match the declared length. */
  bytes: Uint8Array;
  /** The decoded audio, validated before this state was returned. */
  audio: TAudio;
}

export interface PreparedStrip<TAudio> {
  id: string;
  settings: ProjectChannelSettings;
  source:
    | PreparedFileSource<TAudio>
    | ToneSourceDescriptor
    | DeviceSourceDescriptor
    | ComputerSourceDescriptor
    | SuiteSourceDescriptor;
}

export interface PreparedProject<TAudio> {
  name: string;
  createdAt: string;
  savedAt: string;
  master: ProjectMasterV1;
  strips: PreparedStrip<TAudio>[];
  docked: ProjectDockedV1[];
  /** Actionable notices for reconnect-only sources (device/computer/suite). */
  warnings: string[];
}

export interface ReadProjectOptions<TAudio> {
  decodeAudio: AudioDecoder<TAudio>;
  maxAssetBytes?: number;
  maxTotalAssetBytes?: number;
}

function reconnectWarning(
  source: DeviceSourceDescriptor | ComputerSourceDescriptor | SuiteSourceDescriptor,
  settings: ProjectChannelSettings,
  docked: ProjectDockedV1[],
): string {
  if (source.kind === "device") {
    return `Reconnect the audio input "${source.label}" to restore "${settings.name}". Streams and permissions are never saved.`;
  }
  if (source.kind === "computer") {
    return `Re-share computer/tab audio to restore "${settings.name}". Streams and permissions are never saved.`;
  }
  const tool = docked.find((entry) => entry.sessionId === source.sessionId);
  return `Re-dock ${tool?.name ?? "the Boy tool"} and re-route its audio to restore "${settings.name}".`;
}

/**
 * Read, structurally validate, and preflight a project archive. Rejects wrong
 * app markers, unknown/future versions, invalid fields, duplicate ids, unsafe or
 * colliding asset paths, missing or extra assets, size mismatches, and any audio
 * that fails to decode. On success every file asset is already decoded, so the
 * caller may replace a live mixer without risk of a mid-teardown decode failure.
 */
export async function readProjectArchive<TAudio>(
  data: Blob | ArrayBuffer | Uint8Array,
  options: ReadProjectOptions<TAudio>,
): Promise<PreparedProject<TAudio>> {
  const maxAssetBytes = options.maxAssetBytes ?? MAX_ASSET_BYTES;
  const maxTotalAssetBytes = options.maxTotalAssetBytes ?? MAX_TOTAL_ASSET_BYTES;

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data as ArrayBuffer);
  } catch {
    throw new ProjectFormatError("malformed", "The file is not a readable ZIP archive.");
  }

  const manifestEntry = zip.file(PROJECT_MANIFEST_PATH);
  if (!manifestEntry) throw new ProjectFormatError("not-mixboy", "The archive has no MixBoy manifest.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(await manifestEntry.async("string"));
  } catch {
    throw new ProjectFormatError("malformed", "The project manifest is not valid JSON.");
  }

  const manifest = validateManifest(parsed);
  const referenced = referencedAssetPaths(manifest);
  const referencedSet = new Set(referenced);

  // Reject any archive entry that is neither the manifest nor a referenced asset.
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (path === PROJECT_MANIFEST_PATH) continue;
    if (referencedSet.has(path)) continue;
    if (path.startsWith(PROJECT_AUDIO_DIR)) {
      throw new ProjectFormatError("asset-extra", `The archive holds an unreferenced asset "${path}".`);
    }
    throw new ProjectFormatError("asset-extra", `The archive holds an unexpected entry "${path}".`);
  }

  const decoded = new Map<string, { bytes: Uint8Array; audio: TAudio }>();
  let totalBytes = 0;
  for (const strip of manifest.strips) {
    if (strip.source.kind !== "file") continue;
    const { asset, byteLength, filename, mime } = strip.source;
    const entry = zip.file(asset);
    if (!entry) throw new ProjectFormatError("asset-missing", `The asset "${asset}" is missing from the archive.`);

    const buffer = await entry.async("arraybuffer");
    if (buffer.byteLength !== byteLength) {
      throw new ProjectFormatError(
        "asset-size-mismatch",
        `The asset "${asset}" is ${buffer.byteLength} bytes but the manifest declared ${byteLength}.`,
      );
    }
    if (buffer.byteLength > maxAssetBytes) {
      throw new ProjectFormatError("asset-size-mismatch", `The asset "${asset}" exceeds the size limit.`);
    }
    totalBytes += buffer.byteLength;
    if (totalBytes > maxTotalAssetBytes) {
      throw new ProjectFormatError("asset-size-mismatch", "The project's assets exceed the total size limit.");
    }

    let audio: TAudio;
    try {
      // decodeAudioData detaches its input, so hand it a private copy and keep ours.
      audio = await options.decodeAudio(buffer.slice(0), { filename, mime });
    } catch (caught) {
      throw new ProjectFormatError(
        "asset-undecodable",
        `The asset "${asset}" (${filename}) could not be decoded as audio: ${
          caught instanceof Error ? caught.message : "unknown error"
        }.`,
      );
    }
    decoded.set(asset, { bytes: new Uint8Array(buffer), audio });
  }

  const warnings: string[] = [];
  const strips: PreparedStrip<TAudio>[] = manifest.strips.map((strip) => {
    if (strip.source.kind === "file") {
      const ready = decoded.get(strip.source.asset)!;
      return {
        id: strip.id,
        settings: strip.settings,
        source: { ...strip.source, bytes: ready.bytes, audio: ready.audio },
      };
    }
    if (strip.source.kind !== "tone") {
      warnings.push(reconnectWarning(strip.source, strip.settings, manifest.docked));
    }
    return { id: strip.id, settings: strip.settings, source: strip.source };
  });

  return {
    name: manifest.name,
    createdAt: manifest.createdAt,
    savedAt: manifest.savedAt,
    master: manifest.master,
    strips,
    docked: manifest.docked,
    warnings,
  };
}
