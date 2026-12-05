export const MIXBOY_PCM_TRANSPORT = "mixboy-pcm-f32-v1" as const;
export const MIXBOY_PCM_CHANNELS = 2 as const;
export const MIXBOY_PCM_MIN_SAMPLE_RATE = 8_000;
export const MIXBOY_PCM_MAX_SAMPLE_RATE = 192_000;

export interface PcmStreamDescription {
  transport: typeof MIXBOY_PCM_TRANSPORT;
  streamId: string;
  sampleRate: number;
  channels: typeof MIXBOY_PCM_CHANNELS;
}

let streamCounter = 0;

export function newPcmStreamId(randomHex = globalThis.crypto?.randomUUID?.().replace(/-/g, "") ?? "s"): string {
  streamCounter = (streamCounter + 1) % 1_000_000;
  const suffix = /^[a-zA-Z0-9_-]+$/.test(randomHex) ? randomHex.slice(0, 24) : "s";
  return `mixboy-${streamCounter.toString(36)}-${suffix}`.slice(0, 128);
}

export function pcmStreamDescription(streamId: string, sampleRate: number): PcmStreamDescription {
  return { transport: MIXBOY_PCM_TRANSPORT, streamId, sampleRate, channels: MIXBOY_PCM_CHANNELS };
}

export type CaptureControlMessage =
  | { type: "mixboy:capture-live" }
  | { type: "mixboy:capture-mismatch"; sinkRate: number; sourceRate: number }
  | { type: "mixboy:capture-stall" }
  | { type: "mixboy:capture-failure"; reason: string };

export function isCaptureControlMessage(value: unknown): value is CaptureControlMessage {
  if (!value || typeof value !== "object") return false;
  return [
    "mixboy:capture-live",
    "mixboy:capture-mismatch",
    "mixboy:capture-stall",
    "mixboy:capture-failure",
  ].includes(String((value as { type?: unknown }).type));
}

export function validPcmStreamId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function isPcmStreamDescription(value: unknown): value is PcmStreamDescription {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PcmStreamDescription>;
  return candidate.transport === MIXBOY_PCM_TRANSPORT &&
    validPcmStreamId(candidate.streamId) &&
    Number.isInteger(candidate.sampleRate) &&
    (candidate.sampleRate ?? 0) >= MIXBOY_PCM_MIN_SAMPLE_RATE &&
    (candidate.sampleRate ?? 0) <= MIXBOY_PCM_MAX_SAMPLE_RATE &&
    candidate.channels === MIXBOY_PCM_CHANNELS;
}
