const TRANSPORT = "mixboy-pcm-f32-v1";
const CHANNELS = 2;
const PREBUFFER_BLOCKS = 2;
const MAX_BUFFERED_BLOCKS = 8;
// How long the return may stay completely empty before it counts as a dead route
// (not mere transport jitter). A brief underrun re-prebuffers and resumes
// silently; a SUSTAINED one is surfaced once as `pcm-starved` so a consumer that
// cares — the master insert, whose engaged crossfade holds the dry master at 0 —
// can fail open to the dry mix instead of playing silence. Ordinary sources
// ignore it and keep their auto-resume behaviour.
const STARVE_MS = 250;

class MixboyPcmPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.link = null;
    this.queue = [];
    this.queuedFrames = 0;
    this.prebufferFrames = 0;
    this.maxBufferedFrames = 0;
    this.running = false;
    this.closed = false;
    this.lastSequence = -1;
    // Sustained-starvation tracking: consecutive silent frames, and a one-shot
    // latch so `pcm-starved` is posted once per dead-route episode (reset when
    // audio resumes) rather than every quantum.
    this.starvedFrames = 0;
    this.starveReported = false;
    this.hasProducedAudio = false;
    this.starveThresholdFrames = Math.max(1, Math.ceil((STARVE_MS / 1000) * sampleRate));
    this.port.onmessage = (event) => this.handleControl(event);
  }

  handleControl(event) {
    if (event.data?.type === "mixboy:pcm-close") {
      this.close("MixBoy closed lossless playback", false);
      return;
    }
    if (event.data?.type !== "mixboy:pcm-attach-port" || !event.ports?.length || this.link) return;
    this.link = event.ports[0];
    this.link.onmessage = (message) => this.handleBlock(message.data);
    this.link.onmessageerror = () => {
      this.close("The lossless source message could not be decoded", true);
    };
    this.link.start();
    this.link.postMessage({
      type: "mixboy:pcm-sink-ready",
      transport: TRANSPORT,
      sampleRate,
      channels: CHANNELS,
    });
    this.port.postMessage({ type: "mixboy:pcm-sink-attached" });
  }

  recycle(block) {
    if (!this.link || !block?.samples?.byteLength) return;
    try {
      this.link.postMessage(
        { type: "mixboy:pcm-recycle", samples: block.samples },
        [block.samples],
      );
    } catch {
      // A closing source may already have transferred or discarded the port.
    }
  }

  dropOldest() {
    const block = this.queue.shift();
    if (!block) return;
    this.queuedFrames -= block.frames - block.offset;
    this.recycle(block);
  }

  handleBlock(message) {
    if (this.closed || message?.type !== "mixboy:pcm-block") return;
    const frames = message.frames;
    const sequence = message.sequence;
    const samples = message.samples;
    if (
      message.transport !== TRANSPORT ||
      message.sampleRate !== sampleRate ||
      message.channels !== CHANNELS ||
      !Number.isSafeInteger(sequence) || sequence < 0 || sequence <= this.lastSequence ||
      !Number.isInteger(frames) || frames <= 0 || frames > 4096 ||
      !(samples instanceof ArrayBuffer) || samples.byteLength !== frames * CHANNELS * 4
    ) {
      if (samples instanceof ArrayBuffer) this.recycle({ samples });
      return;
    }
    this.lastSequence = sequence;
    if (!this.prebufferFrames) {
      this.prebufferFrames = frames * PREBUFFER_BLOCKS;
      this.maxBufferedFrames = frames * MAX_BUFFERED_BLOCKS;
    }
    while (this.queue.length && this.queuedFrames + frames > this.maxBufferedFrames) {
      this.dropOldest();
    }
    this.queue.push({
      samples,
      data: new Float32Array(samples),
      frames,
      offset: 0,
    });
    this.queuedFrames += frames;
  }

  close(reason, notifyMain) {
    if (this.closed) return;
    this.closed = true;
    while (this.queue.length) this.dropOldest();
    this.link?.close();
    this.link = null;
    if (notifyMain) {
      this.port.postMessage({
        type: "mixboy:pcm-sink-failure",
        reason,
      });
    }
  }

  process(_inputs, outputs) {
    if (this.closed) return false;
    const output = outputs[0];
    const left = output?.[0];
    const right = output?.[1];
    if (!left || !right) return true;
    left.fill(0);
    right.fill(0);

    let written = 0;
    // Drain only once past the prebuffer (or already running); otherwise emit the
    // silence above and fall through to starve accounting.
    if (this.running || (this.prebufferFrames && this.queuedFrames >= this.prebufferFrames)) {
      this.running = true;
      while (written < left.length) {
        const block = this.queue[0];
        if (!block) {
          this.running = false;
          this.port.postMessage({ type: "mixboy:pcm-underrun" });
          break;
        }
        const available = block.frames - block.offset;
        const count = Math.min(available, left.length - written);
        left.set(block.data.subarray(block.offset, block.offset + count), written);
        right.set(
          block.data.subarray(block.frames + block.offset, block.frames + block.offset + count),
          written,
        );
        block.offset += count;
        written += count;
        this.queuedFrames -= count;
        if (block.offset === block.frames) {
          this.queue.shift();
          this.recycle(block);
        }
      }
    }

    // Sustained-starvation accounting. Only AFTER the route has produced real audio
    // once — a pre-first-block startup prebuffer is normal silence, not a dropout,
    // and must not fail the master insert open before it ever engages.
    if (written > 0) {
      this.hasProducedAudio = true;
      this.starvedFrames = 0;
      this.starveReported = false;
    } else if (this.hasProducedAudio) {
      this.starvedFrames += left.length;
      if (!this.starveReported && this.starvedFrames >= this.starveThresholdFrames) {
        this.starveReported = true;
        this.port.postMessage({ type: "mixboy:pcm-starved" });
      }
    }
    return true;
  }
}

registerProcessor("mixboy-pcm-playback", MixboyPcmPlaybackProcessor);
