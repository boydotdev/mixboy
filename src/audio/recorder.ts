import { MAX_WAV_DATA_BYTES, WAV_BYTES_PER_SAMPLE, projectedWavBytes } from "./wav";
import { WavEncoderPool } from "./wav-session";
import { isRecorderEvent, type EncoderResponse } from "./recorder-messages";

/**
 * PRINT recorder orchestration. This lives entirely outside React renders: the
 * UI hands it a frozen roster of buses to print and receives progress callbacks
 * and, on stop, finished WAV buffers. It taps the mixer at the exact contract
 * points (post-limiter master, post-fader per stem), arms every bus on a shared
 * future render-frame boundary, encodes 24-bit WAV off the audio/UI thread, and
 * tears its taps down cleanly on stop, cancel, or failure while leaving the live
 * monitor path untouched.
 */

export const RENDER_QUANTUM = 128;
export const DEFAULT_BATCH_FRAMES = 8192;
/** Blocks of lead time before capture starts, so every armed bus sees the boundary. */
export const DEFAULT_LEAD_QUANTA = 8;
export const STEREO_CHANNELS = 2;

/**
 * Default friendly ceiling on the *total* memory a single take may hold across
 * all selected buses, enforced well before the hard per-file 4 GiB RIFF guard.
 * Two gibibytes is roughly 63 min of stereo 24-bit at 48 kHz on a single bus.
 */
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const LIMIT_WARN_FRACTION = 0.8;

export function alignToQuantum(frame: number): number {
  return Math.ceil(frame / RENDER_QUANTUM) * RENDER_QUANTUM;
}

/** A block-aligned frame comfortably in the future for a shared arm/stop boundary. */
export function computeBoundaryFrame(currentFrame: number, leadQuanta = DEFAULT_LEAD_QUANTA): number {
  return alignToQuantum(Math.max(0, currentFrame)) + leadQuanta * RENDER_QUANTUM;
}

/** Reduce an arbitrary bus label to a safe WAV filename stem. */
export function sanitizeWavStem(label: string, fallback = "stem"): string {
  const cleaned = (label ?? "")
    .replace(/[^A-Za-z0-9._ -]+/g, " ")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export interface PrintBus {
  /** Stable identity: "master" for the master bus, else the channel id. */
  key: string;
  label: string;
  isMaster: boolean;
}

export interface PrintFile {
  key: string;
  filename: string;
  buffer: ArrayBuffer;
}

/**
 * Freeze collision-safe filenames for a roster. Master is always `master.wav`;
 * stems get a two-digit index prefix so two identically-named strips never
 * collide. The index makes every stem name unique regardless of label.
 */
export function printFilenames(buses: readonly PrintBus[]): { key: string; filename: string }[] {
  let stemIndex = 0;
  return buses.map((bus) => {
    if (bus.isMaster) return { key: bus.key, filename: "master.wav" };
    stemIndex += 1;
    return {
      key: bus.key,
      filename: `${String(stemIndex).padStart(2, "0")}-${sanitizeWavStem(bus.label)}.wav`,
    };
  });
}

/** File name for a single-target download (sanitized + timestamped). */
export function singleDownloadName(bus: PrintBus, timestampIso: string): string {
  const stamp = timestampIso.replace(/[:.]/g, "-");
  const stem = bus.isMaster ? "master" : sanitizeWavStem(bus.label);
  return `mixboy-${stem}-${stamp}.wav`;
}

/** File name for a multi-target ZIP download. */
export function zipDownloadName(timestampIso: string): string {
  return `mixboy-print-${timestampIso.replace(/[:.]/g, "-")}.zip`;
}

export interface PrintProgress {
  /** Elapsed captured seconds (from the master or longest bus). */
  seconds: number;
  frames: number;
  /** Live total bytes across all selected buses (the honest running size). */
  bytes: number;
  busCount: number;
  limitBytes: number;
  /** True once the take passes {@link LIMIT_WARN_FRACTION} of the limit. */
  nearingLimit: boolean;
}

export interface PrintResult {
  files: PrintFile[];
  sampleRate: number;
  frames: number;
}

/** The subset of the mixer the recorder needs; keeps it decoupled and testable. */
export interface RecorderMixer {
  readonly context: BaseAudioContext;
  ensureRecorderWorklet(): Promise<void>;
  createRecorderNode(batchFrames: number): AudioWorkletNode;
  getMasterTapNode(): AudioNode;
  getChannelTapNode(channelId: string): AudioNode | undefined;
}

/** Pluggable WAV encoder (worker in the browser, inline pool under test). */
export interface EncoderBackend {
  open(bus: number, sampleRate: number, channels: number, maxDataBytes: number): void;
  block(bus: number, left: ArrayBuffer, right: ArrayBuffer, frames: number): void;
  finish(bus: number): Promise<ArrayBuffer>;
  onRecycle(handler: (bus: number, left: ArrayBuffer, right: ArrayBuffer) => void): void;
  onError(handler: (bus: number, message: string) => void): void;
  abort(): void;
  dispose(): void;
}

/** Inline, synchronous encoder used as a fallback and in tests. */
export class InlineEncoderBackend implements EncoderBackend {
  private readonly pool = new WavEncoderPool();
  private recycle: (bus: number, left: ArrayBuffer, right: ArrayBuffer) => void = () => {};
  private fail: (bus: number, message: string) => void = () => {};

  open(bus: number, sampleRate: number, channels: number, maxDataBytes: number): void {
    this.pool.open(bus, sampleRate, channels, maxDataBytes);
  }

  block(bus: number, left: ArrayBuffer, right: ArrayBuffer, frames: number): void {
    try {
      this.pool.block(bus, [new Float32Array(left), new Float32Array(right)], frames);
      this.recycle(bus, left, right);
    } catch (error) {
      this.fail(bus, error instanceof Error ? error.message : "The WAV encoder failed.");
    }
  }

  finish(bus: number): Promise<ArrayBuffer> {
    return Promise.resolve(this.pool.finish(bus));
  }

  onRecycle(handler: (bus: number, left: ArrayBuffer, right: ArrayBuffer) => void): void {
    this.recycle = handler;
  }

  onError(handler: (bus: number, message: string) => void): void {
    this.fail = handler;
  }

  abort(): void {
    this.pool.abort();
  }

  dispose(): void {
    this.pool.abort();
  }
}

/** Worker-backed encoder. Constructed lazily so tests never spin up a Worker. */
class WorkerEncoderBackend implements EncoderBackend {
  private readonly pending = new Map<number, { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void }>();
  private recycle: (bus: number, left: ArrayBuffer, right: ArrayBuffer) => void = () => {};
  private fail: (bus: number, message: string) => void = () => {};

  constructor(private readonly worker: Worker) {
    this.worker.onmessage = (event: MessageEvent<EncoderResponse>) => this.handle(event.data);
    this.worker.onerror = () => this.fail(-1, "The WAV encoder worker crashed.");
  }

  private handle(message: EncoderResponse): void {
    if (message.type === "recycle") {
      this.recycle(message.bus, message.left, message.right);
    } else if (message.type === "wav") {
      this.pending.get(message.bus)?.resolve(message.buffer);
      this.pending.delete(message.bus);
    } else if (message.type === "error") {
      const waiter = this.pending.get(message.bus);
      if (waiter) {
        waiter.reject(new Error(message.message));
        this.pending.delete(message.bus);
      }
      this.fail(message.bus, message.message);
    }
  }

  open(bus: number, sampleRate: number, channels: number, maxDataBytes: number): void {
    this.worker.postMessage({ type: "open", bus, sampleRate, channels, maxDataBytes });
  }

  block(bus: number, left: ArrayBuffer, right: ArrayBuffer, frames: number): void {
    this.worker.postMessage({ type: "block", bus, left, right, frames }, [left, right]);
  }

  finish(bus: number): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      this.pending.set(bus, { resolve, reject });
      this.worker.postMessage({ type: "finish", bus });
    });
  }

  onRecycle(handler: (bus: number, left: ArrayBuffer, right: ArrayBuffer) => void): void {
    this.recycle = handler;
  }

  onError(handler: (bus: number, message: string) => void): void {
    this.fail = handler;
  }

  abort(): void {
    this.worker.postMessage({ type: "abort" });
  }

  dispose(): void {
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
  }
}

/** Build the default encoder backend: a module Worker, or inline if unavailable. */
export function createEncoderBackend(): EncoderBackend {
  if (typeof Worker !== "undefined") {
    try {
      const worker = new Worker(new URL("./wav-encoder.worker.ts", import.meta.url), { type: "module" });
      return new WorkerEncoderBackend(worker);
    } catch {
      // Fall through to the inline encoder.
    }
  }
  return new InlineEncoderBackend();
}

export interface PrintOptions {
  maxTotalBytes?: number;
  batchFrames?: number;
  leadQuanta?: number;
  onProgress?: (progress: PrintProgress) => void;
  onError?: (message: string) => void;
  /**
   * Fired once when the take reaches the safe size limit. The owner should call
   * {@link PrintRecorder.stop} to finalize and save the take up to this point;
   * the recorder never silently discards audio.
   */
  onLimit?: (message: string) => void;
  encoderBackend?: EncoderBackend;
  now?: () => number;
}

interface BusRuntime {
  index: number;
  bus: PrintBus;
  node: AudioWorkletNode;
  tap: AudioNode | null;
  frames: number;
  bytes: number;
  done: boolean;
}

type Phase = "idle" | "arming" | "recording" | "finishing" | "done" | "failed";

export class PrintRecorder {
  private readonly mixer: RecorderMixer;
  private readonly maxTotalBytes: number;
  private readonly batchFrames: number;
  private readonly leadQuanta: number;
  private readonly onProgress?: (progress: PrintProgress) => void;
  private readonly onError?: (message: string) => void;
  private readonly onLimit?: (message: string) => void;
  private readonly now: () => number;

  private phase: Phase = "idle";
  private limitHit = false;
  private backend: EncoderBackend | null = null;
  private sink: GainNode | null = null;
  private buses: BusRuntime[] = [];
  private frozen: PrintBus[] = [];
  private sampleRate = 0;
  private startedAtMs = 0;
  private doneWaiters: (() => void) | null = null;

  constructor(mixer: RecorderMixer, options: PrintOptions = {}) {
    this.mixer = mixer;
    this.maxTotalBytes = Math.min(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES, MAX_WAV_DATA_BYTES);
    this.batchFrames = options.batchFrames ?? DEFAULT_BATCH_FRAMES;
    this.leadQuanta = options.leadQuanta ?? DEFAULT_LEAD_QUANTA;
    this.onProgress = options.onProgress;
    this.onError = options.onError;
    this.onLimit = options.onLimit;
    this.backend = options.encoderBackend ?? null;
    this.now = options.now ?? (() => Date.now());
  }

  get active(): boolean {
    return this.phase === "arming" || this.phase === "recording";
  }

  get roster(): readonly PrintBus[] {
    return this.frozen;
  }

  /** Bytes a take of `seconds` at the current shape would occupy across all buses. */
  projectedBytes(seconds: number): number {
    const frames = Math.round(seconds * this.sampleRate);
    return this.frozen.reduce((total) => total + projectedWavBytes(frames, STEREO_CHANNELS), 0);
  }

  async start(buses: readonly PrintBus[]): Promise<void> {
    if (this.active) throw new Error("A print is already running.");
    if (!buses.length) throw new Error("Select at least the master or one channel to print.");
    this.phase = "arming";
    this.limitHit = false;
    this.frozen = buses.map((bus) => ({ ...bus }));
    this.sampleRate = this.mixer.context.sampleRate;
    try {
      await this.mixer.ensureRecorderWorklet();
      this.backend ??= createEncoderBackend();
      this.backend.onRecycle((busIndex, left, right) => this.recycle(busIndex, left, right));
      this.backend.onError((_, message) => this.failFrom(message));

      const context = this.mixer.context;
      const sink = context.createGain();
      sink.gain.value = 0; // silent: keeps recorder nodes pulled without any monitor leak
      sink.connect(context.destination);
      this.sink = sink;

      this.buses = this.frozen.map((bus, index) => {
        const node = this.mixer.createRecorderNode(this.batchFrames);
        const tap = bus.isMaster ? this.mixer.getMasterTapNode() : this.mixer.getChannelTapNode(bus.key) ?? null;
        tap?.connect(node);
        node.connect(sink);
        this.backend!.open(index, this.sampleRate, STEREO_CHANNELS, MAX_WAV_DATA_BYTES);
        const runtime: BusRuntime = { index, bus, node, tap, frames: 0, bytes: 0, done: false };
        node.port.onmessage = (event) => this.handleNode(runtime, event.data);
        return runtime;
      });

      const startFrame = computeBoundaryFrame(this.currentFrameEstimate(), this.leadQuanta);
      for (const runtime of this.buses) {
        runtime.node.port.postMessage({
          type: "mixboy:print-arm",
          startFrame,
          batchFrames: this.batchFrames,
        });
      }
      this.startedAtMs = this.now();
      this.phase = "recording";
    } catch (error) {
      this.teardown();
      this.phase = "failed";
      throw error instanceof Error ? error : new Error("Could not start the print.");
    }
  }

  async stop(): Promise<PrintResult> {
    if (this.phase !== "recording") throw new Error("No print is running.");
    this.phase = "finishing";
    const stopFrame = computeBoundaryFrame(this.currentFrameEstimate(), this.leadQuanta);
    const allDone = new Promise<void>((resolve) => {
      this.doneWaiters = resolve;
      if (this.buses.every((runtime) => runtime.done)) resolve();
    });
    for (const runtime of this.buses) {
      if (!runtime.done) runtime.node.port.postMessage({ type: "mixboy:print-stop", stopFrame });
    }
    // Bound the wait so a lost 'done' still finalizes the take.
    await Promise.race([allDone, this.delay(4000)]);

    const files: PrintFile[] = [];
    const names = printFilenames(this.frozen);
    let frames = 0;
    try {
      for (const runtime of this.buses) {
        const buffer = await this.backend!.finish(runtime.index);
        files.push({ key: runtime.bus.key, filename: names[runtime.index]!.filename, buffer });
        frames = Math.max(frames, runtime.frames);
      }
    } finally {
      this.teardown();
      this.phase = "done";
    }
    return { files, sampleRate: this.sampleRate, frames };
  }

  /** Discard the take and restore the graph without producing files. */
  cancel(): void {
    if (this.phase === "idle" || this.phase === "done") return;
    for (const runtime of this.buses) runtime.node.port.postMessage({ type: "mixboy:print-close" });
    this.backend?.abort();
    this.teardown();
    this.phase = "idle";
  }

  private currentFrameEstimate(): number {
    return Math.round(this.mixer.context.currentTime * this.sampleRate);
  }

  private handleNode(runtime: BusRuntime, data: unknown): void {
    if (!isRecorderEvent(data)) return;
    if (data.type === "mixboy:print-block") {
      runtime.frames += data.frames;
      runtime.bytes += data.frames * STEREO_CHANNELS * WAV_BYTES_PER_SAMPLE;
      this.backend?.block(runtime.index, data.left, data.right, data.frames);
      this.emitProgress();
      this.enforceMemoryLimit();
    } else if (data.type === "mixboy:print-done") {
      runtime.done = true;
      if (this.doneWaiters && this.buses.every((entry) => entry.done)) {
        const resolve = this.doneWaiters;
        this.doneWaiters = null;
        resolve();
      }
    }
  }

  private recycle(busIndex: number, left: ArrayBuffer, right: ArrayBuffer): void {
    const runtime = this.buses.find((entry) => entry.index === busIndex);
    if (!runtime || runtime.done) return;
    try {
      runtime.node.port.postMessage({ type: "mixboy:print-recycle", left, right }, [left, right]);
    } catch {
      // Node already closed; drop the buffers.
    }
  }

  private totalBytes(): number {
    return this.buses.reduce((total, runtime) => total + runtime.bytes, 0);
  }

  private emitProgress(): void {
    if (!this.onProgress) return;
    const frames = this.buses.reduce((max, runtime) => Math.max(max, runtime.frames), 0);
    const bytes = this.totalBytes();
    this.onProgress({
      seconds: this.sampleRate ? frames / this.sampleRate : 0,
      frames,
      bytes,
      busCount: this.buses.length,
      limitBytes: this.maxTotalBytes,
      nearingLimit: bytes >= this.maxTotalBytes * LIMIT_WARN_FRACTION,
    });
  }

  private enforceMemoryLimit(): void {
    if (this.limitHit || this.phase !== "recording") return;
    const overTotal = this.totalBytes() >= this.maxTotalBytes;
    const overRiff = this.buses.some((runtime) => runtime.bytes >= MAX_WAV_DATA_BYTES);
    if (overTotal || overRiff) {
      this.limitHit = true;
      this.onLimit?.(
        "The print reached its safe size limit. Stopping now and saving the take up to this point.",
      );
    }
  }

  private failFrom(message: string): void {
    if (this.phase === "failed" || this.phase === "done") return;
    this.phase = "failed";
    this.backend?.abort();
    this.teardown();
    this.onError?.(message);
  }

  private teardown(): void {
    for (const runtime of this.buses) {
      runtime.node.port.onmessage = null;
      try {
        runtime.tap?.disconnect(runtime.node);
      } catch {
        // Tap may already be gone if its source was removed.
      }
      try {
        runtime.node.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    if (this.sink) {
      try {
        this.sink.disconnect();
      } catch {
        // Already disconnected.
      }
      this.sink = null;
    }
    this.buses = [];
    this.doneWaiters = null;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (typeof setTimeout === "function") setTimeout(resolve, ms);
      else resolve();
    });
  }

  dispose(): void {
    this.cancel();
    this.backend?.dispose();
    this.backend = null;
  }
}
