/**
 * Message contracts shared between the PRINT recorder, its worklet, and the WAV
 * encoder worker. Kept in one place so the transfer shapes never drift.
 */

/** Main thread → recorder worklet. */
export type RecorderControl =
  | { type: "mixboy:print-arm"; startFrame: number; batchFrames: number }
  | { type: "mixboy:print-stop"; stopFrame: number }
  | { type: "mixboy:print-recycle"; left: ArrayBuffer; right: ArrayBuffer }
  | { type: "mixboy:print-close" };

/** Recorder worklet → main thread. */
export type RecorderEvent =
  | { type: "mixboy:print-block"; left: ArrayBuffer; right: ArrayBuffer; frames: number }
  | { type: "mixboy:print-done"; totalFrames: number };

export function isRecorderEvent(value: unknown): value is RecorderEvent {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "mixboy:print-block" || type === "mixboy:print-done";
}

/** Main thread → encoder worker. */
export type EncoderRequest =
  | { type: "open"; bus: number; sampleRate: number; channels: number; maxDataBytes: number }
  | { type: "block"; bus: number; left: ArrayBuffer; right: ArrayBuffer; frames: number }
  | { type: "finish"; bus: number }
  | { type: "abort" };

/** Encoder worker → main thread. */
export type EncoderResponse =
  | { type: "recycle"; bus: number; left: ArrayBuffer; right: ArrayBuffer }
  | { type: "wav"; bus: number; buffer: ArrayBuffer }
  | { type: "error"; bus: number; message: string };
