import {
  MAX_NAME_LENGTH,
  PROJECT_FILE_EXTENSION,
  PROJECT_SUITE_SOURCE_IDS,
  type ProjectDockedV1,
  type ProjectSuiteSourceId,
} from "./format";
import type { PreparedStrip } from "./archive";

/**
 * Pure, DOM-free adapters that translate between live MixBoy `App`/mixer state
 * and the portable project format. Kept beside the schema so both the save and
 * restore paths — and their unit tests — share one source of truth and never
 * drift. Nothing here touches Web Audio, storage, or React.
 */

export const DEFAULT_PROJECT_NAME = "Untitled mix";

/** A minimal docked-tool shape; the real `DockedSource` in `App` is a superset. */
export interface DockedLike {
  config: { id: string };
  sessionId: string;
  instanceNumber: number;
  name: string;
}

/**
 * Every kind of authoritative change the console can make. The project's dirty
 * flag tracks only edits that alter what a saved archive would contain — meter,
 * status, and transport churn is presentation/live state and never dirties.
 */
export type ProjectMutation =
  | "add-source"
  | "remove-source"
  | "settings"
  | "master"
  | "dock"
  | "fx"
  | "name"
  | "meter"
  | "status"
  | "transport"
  | "load"
  | "save";

const NON_DIRTYING: ReadonlySet<ProjectMutation> = new Set([
  "meter",
  "status",
  "transport",
  "load",
  "save",
]);

/** True when a mutation changes saved project content and should set dirty. */
export function mutationMarksDirty(mutation: ProjectMutation): boolean {
  return !NON_DIRTYING.has(mutation);
}

/** Trim, strip control characters, collapse whitespace, and clamp a display name. */
export function sanitizeProjectName(name: string): string {
  let cleaned = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    // Replace C0/C1 control characters (incl. DEL) with a single space.
    cleaned += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return cleaned || DEFAULT_PROJECT_NAME;
}

/** A filesystem-safe `<name>.mixboy` download filename derived from a project name. */
export function projectDownloadName(name: string): string {
  const base = sanitizeProjectName(name)
    .replace(/[^A-Za-z0-9._ -]+/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 80)
    .replace(/[.-]+$/, "");
  return `${base || "mixboy-project"}${PROJECT_FILE_EXTENSION}`;
}

function isSuiteSourceId(id: string): id is ProjectSuiteSourceId {
  return (PROJECT_SUITE_SOURCE_IDS as readonly string[]).includes(id);
}

/**
 * Build the ordered docked-manifest entries for a save. FxBoy copies carry their
 * current pre-fader send selection; other tools carry none. Unknown source ids
 * (never expected) are dropped so a manifest can only reference known tools.
 */
export function buildDockedManifest(
  docked: readonly DockedLike[],
  fxInputs: Readonly<Record<string, readonly string[]>>,
): ProjectDockedV1[] {
  const result: ProjectDockedV1[] = [];
  for (const entry of docked) {
    if (!isSuiteSourceId(entry.config.id)) continue;
    const manifest: ProjectDockedV1 = {
      sessionId: entry.sessionId,
      sourceId: entry.config.id,
      instanceNumber: entry.instanceNumber,
      name: entry.name,
    };
    if (entry.config.id === "fxboy") {
      manifest.fxSendSources = [...(fxInputs[entry.sessionId] ?? [])];
    }
    result.push(manifest);
  }
  return result;
}

/** A truthful, origin-safe reconnect hint for a restored live-input placeholder. */
export interface ReconnectPlaceholder {
  channelId: string;
  kind: "device" | "computer";
  label: string;
  deviceId?: string;
}

/**
 * Extract the reconnect hints a restored project needs to render disconnected
 * device/computer strips with a per-strip RECONNECT gesture. File/tone/suite
 * strips are restored directly and never appear here.
 */
export function reconnectPlaceholders<T>(
  strips: readonly PreparedStrip<T>[],
): Record<string, ReconnectPlaceholder> {
  const map: Record<string, ReconnectPlaceholder> = {};
  for (const strip of strips) {
    if (strip.source.kind === "device") {
      map[strip.id] = {
        channelId: strip.id,
        kind: "device",
        label: strip.source.label,
        ...(strip.source.deviceId ? { deviceId: strip.source.deviceId } : {}),
      };
    } else if (strip.source.kind === "computer") {
      map[strip.id] = { channelId: strip.id, kind: "computer", label: strip.source.label };
    }
  }
  return map;
}

/** The initial FxBoy routing selection map keyed by session id, from a manifest. */
export function fxInputsFromDocked(
  docked: readonly ProjectDockedV1[],
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const entry of docked) {
    if (entry.sourceId === "fxboy") map[entry.sessionId] = [...(entry.fxSendSources ?? [])];
  }
  return map;
}
