import { sessionIdForSuiteChannel } from "../audio/bridge";
import type { ChannelSnapshot, FileSourceData } from "../audio/mixer";
import type { ProjectBuildInput, ProjectStripInput, StripSourceInput } from "./archive";
import type { ProjectDockedV1 } from "./format";

/**
 * Compose a {@link ProjectBuildInput} from a live mixer without pulling archive
 * or persistence logic into `App.tsx`. Structural interface so it stays testable
 * and decoupled from the concrete `MixerEngine`.
 */
export interface CaptureMixer {
  getSnapshots(): ChannelSnapshot[];
  getMasterDb(): number;
  getFileSource(channelId: string): FileSourceData | undefined;
  getToneFrequency(channelId: string): number | undefined;
}

export interface CaptureOptions {
  name: string;
  createdAt: string;
  savedAt: string;
  /** Docked Boy tools in dock order, including FxBoy send references. */
  docked: ProjectDockedV1[];
  /**
   * The docked FxBoy session id currently used as the master insert, or null.
   * Persisted as reconnect intent only; ignored unless it names a docked FxBoy.
   */
  masterInsert?: string | null;
}

function sourceForSnapshot(mixer: CaptureMixer, channel: ChannelSnapshot): StripSourceInput | null {
  switch (channel.kind) {
    case "file": {
      const deck = mixer.getFileSource(channel.id);
      if (!deck) return null;
      return {
        kind: "file",
        bytes: deck.bytes,
        filename: deck.filename,
        mime: deck.mime,
        loop: deck.loop,
        playheadSeconds: deck.playheadSeconds,
      };
    }
    case "tone":
      return { kind: "tone", frequency: mixer.getToneFrequency(channel.id) ?? 440 };
    case "device":
      // Origin-safe reconnect hint only — no stream or permission is captured.
      return { kind: "device", label: channel.name };
    case "computer":
      return { kind: "computer", label: channel.name };
    case "suite": {
      const sessionId = sessionIdForSuiteChannel(channel.id);
      return sessionId ? { kind: "suite", sessionId } : null;
    }
    default:
      return null;
  }
}

/**
 * Snapshot the mixer into a build input, preserving strip order, stable ids, and
 * every {@link import("../audio/mixer").ChannelSettings} field plus the master
 * fader. File sources carry their original bytes; device/computer sources become
 * reconnect descriptors. Excludes meter, wake lock, DIM, output sink, recording,
 * and any live stream or permission by construction.
 */
export function captureProjectInput(mixer: CaptureMixer, options: CaptureOptions): ProjectBuildInput {
  const strips: ProjectStripInput[] = [];
  for (const channel of mixer.getSnapshots()) {
    const source = sourceForSnapshot(mixer, channel);
    if (!source) continue;
    strips.push({
      id: channel.id,
      settings: {
        name: channel.name,
        trimDb: channel.trimDb,
        faderDb: channel.faderDb,
        pan: channel.pan,
        muted: channel.muted,
        solo: channel.solo,
      },
      source,
    });
  }
  // The master insert is reconnect intent only, and only if it names a docked
  // FxBoy the archive also carries (so a loaded project can never point at a
  // missing or non-FxBoy session).
  const insertTarget = options.masterInsert
    ? options.docked.find((entry) => entry.sessionId === options.masterInsert && entry.sourceId === "fxboy")
    : undefined;
  return {
    name: options.name,
    createdAt: options.createdAt,
    savedAt: options.savedAt,
    master: {
      faderDb: mixer.getMasterDb(),
      ...(insertTarget ? { insert: { sessionId: insertTarget.sessionId } } : {}),
    },
    strips,
    docked: options.docked,
  };
}
