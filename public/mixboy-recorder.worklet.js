/*
 * MixBoy PRINT recorder worklet.
 *
 * One processor instance taps one bus (the post-limiter master, or a single
 * strip's post-fader signal). It captures nothing until it is *armed* with a
 * shared future render-frame boundary, then every armed bus starts and stops on
 * the exact same `currentFrame` values, so the master and all stems share
 * deterministic start/stop boundaries and identical frame counts.
 *
 * Captured samples are batched into planar Float32 blocks and transferred to the
 * main thread without copying; emptied buffers are recycled back into a free
 * pool so steady-state capture never allocates on the audio render thread. This
 * worklet is deliberately separate from the lossless bridge/insert worklets.
 *
 * If the tapped source is removed mid-take its input simply disappears; the node
 * stays alive through its silent sink connection and keeps writing silence until
 * the shared stop boundary, which is how stems get silence-padded to the common
 * duration.
 */

const CHANNELS = 2;
const RENDER_QUANTUM = 128;
const DEFAULT_BATCH_FRAMES = 8192;
const FREE_POOL_LIMIT = 4;

class MixboyRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = options?.processorOptions?.batchFrames;
    this.batchFrames = Number.isInteger(requested) && requested > 0 ? requested : DEFAULT_BATCH_FRAMES;
    this.armed = false;
    this.closed = false;
    this.finished = false;
    this.startFrame = 0;
    this.stopFrame = null;
    this.totalFrames = 0;
    this.freePool = [];
    this.batch = null;
    this.captured = 0;
    this.port.onmessage = (event) => this.handleControl(event.data);
  }

  handleControl(data) {
    if (!data || typeof data !== "object") return;
    switch (data.type) {
      case "mixboy:print-arm":
        if (this.armed || this.closed) return;
        if (Number.isInteger(data.batchFrames) && data.batchFrames > 0) this.batchFrames = data.batchFrames;
        this.startFrame = Number.isFinite(data.startFrame) ? data.startFrame : 0;
        this.stopFrame = null;
        this.armed = true;
        this.finished = false;
        this.totalFrames = 0;
        this.batch = this.takeBatch();
        this.captured = 0;
        break;
      case "mixboy:print-stop":
        if (!this.armed) return;
        this.stopFrame = Number.isFinite(data.stopFrame) ? data.stopFrame : this.startFrame;
        break;
      case "mixboy:print-recycle":
        if (
          this.freePool.length < FREE_POOL_LIMIT &&
          data.left instanceof ArrayBuffer &&
          data.right instanceof ArrayBuffer &&
          data.left.byteLength === this.batchFrames * 4
        ) {
          this.freePool.push({ left: new Float32Array(data.left), right: new Float32Array(data.right) });
        }
        break;
      case "mixboy:print-close":
        this.close();
        break;
      default:
        break;
    }
  }

  takeBatch() {
    const pooled = this.freePool.pop();
    if (pooled) return pooled;
    return { left: new Float32Array(this.batchFrames), right: new Float32Array(this.batchFrames) };
  }

  flush() {
    const frames = this.captured;
    if (!this.batch) return;
    if (frames <= 0) return;
    const { left, right } = this.batch;
    this.batch = null;
    this.captured = 0;
    try {
      this.port.postMessage(
        { type: "mixboy:print-block", left: left.buffer, right: right.buffer, frames },
        [left.buffer, right.buffer],
      );
    } catch {
      // Main thread went away; stop trying.
      this.close();
    }
  }

  process(inputs) {
    if (this.closed) return false;
    if (!this.armed || this.finished) return true;

    const input = inputs[0];
    const inLeft = input && input[0];
    const inRight = input && (input[1] || input[0]);
    const quantum = inLeft ? inLeft.length : RENDER_QUANTUM;
    const blockStart = currentFrame;
    const blockEnd = blockStart + quantum;

    const stopEff = this.stopFrame === null ? Infinity : this.stopFrame;
    const localStart = Math.max(this.startFrame, blockStart);
    const localEnd = Math.min(stopEff, blockEnd);

    if (localEnd > localStart) {
      if (!this.batch) this.batch = this.takeBatch();
      for (let frame = localStart; frame < localEnd; frame += 1) {
        const srcIndex = frame - blockStart;
        this.batch.left[this.captured] = inLeft ? inLeft[srcIndex] || 0 : 0;
        this.batch.right[this.captured] = inRight ? inRight[srcIndex] || 0 : 0;
        this.captured += 1;
        this.totalFrames += 1;
        if (this.captured === this.batchFrames) {
          this.flush();
          this.batch = this.takeBatch();
        }
      }
    }

    if (this.stopFrame !== null && blockEnd >= this.stopFrame) {
      this.flush();
      this.finished = true;
      this.armed = false;
      this.port.postMessage({ type: "mixboy:print-done", totalFrames: this.totalFrames });
    }
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.armed = false;
    this.batch = null;
    this.freePool.length = 0;
    this.port.onmessage = null;
  }
}

registerProcessor("mixboy-recorder", MixboyRecorderProcessor);
