/* MixBoy -> FxBoy lossless planar stereo PCM capture. */
const TRANSPORT = "mixboy-pcm-f32-v1";
const CHANNELS = 2;
const MAX_FRAMES = 4096;
const MAX_INFLIGHT_BLOCKS = 8;
const FREE_POOL_LIMIT = 12;
const STALL_QUANTA = 96;

class MixboyPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.link = null;
    this.sinkReady = false;
    this.closed = false;
    this.sequence = 0;
    this.inFlight = 0;
    this.freePool = [];
    this.stallCount = 0;
    this.stallReported = false;
    this.port.onmessage = (event) => this.handleControl(event);
  }

  handleControl(event) {
    const data = event.data;
    if (data?.type === "mixboy:capture-close") {
      this.close(false);
      return;
    }
    if (data?.type !== "mixboy:capture-attach-link" || !event.ports?.length || this.link) return;
    this.link = event.ports[0];
    this.link.onmessage = (message) => this.handleLink(message.data);
    this.link.onmessageerror = () => this.close(true, "The lossless link message could not be decoded.");
    this.link.start();
  }

  handleLink(data) {
    if (!data || this.closed) return;
    if (data.type === "mixboy:pcm-sink-ready") {
      if (data.sampleRate !== sampleRate || data.channels !== CHANNELS) {
        this.port.postMessage({
          type: "mixboy:capture-mismatch",
          sinkRate: typeof data.sampleRate === "number" ? data.sampleRate : 0,
          sourceRate: sampleRate,
        });
        return;
      }
      if (!this.sinkReady) {
        this.sinkReady = true;
        this.port.postMessage({ type: "mixboy:capture-live" });
      }
      return;
    }
    if (data.type === "mixboy:pcm-recycle" && data.samples instanceof ArrayBuffer) {
      if (this.inFlight > 0) this.inFlight -= 1;
      if (this.freePool.length < FREE_POOL_LIMIT) this.freePool.push(data.samples);
    }
  }

  takeBuffer(byteLength) {
    while (this.freePool.length) {
      const buffer = this.freePool.pop();
      if (buffer.byteLength === byteLength) return buffer;
    }
    return new ArrayBuffer(byteLength);
  }

  process(inputs) {
    if (this.closed) return false;
    if (!this.sinkReady || !this.link) return true;
    const input = inputs[0];
    const left = input?.[0];
    if (!left) return true;
    const right = input[1] || left;
    const frames = left.length;
    if (!frames || frames > MAX_FRAMES) return true;
    if (this.inFlight >= MAX_INFLIGHT_BLOCKS) {
      this.stallCount += 1;
      if (this.stallCount >= STALL_QUANTA && !this.stallReported) {
        this.stallReported = true;
        this.port.postMessage({ type: "mixboy:capture-stall" });
      }
      return true;
    }
    this.stallCount = 0;
    this.stallReported = false;
    const buffer = this.takeBuffer(frames * CHANNELS * 4);
    const view = new Float32Array(buffer);
    view.set(left.subarray(0, frames), 0);
    view.set(right.subarray(0, frames), frames);
    try {
      this.link.postMessage({
        type: "mixboy:pcm-block",
        transport: TRANSPORT,
        sampleRate,
        channels: CHANNELS,
        sequence: this.sequence++,
        frames,
        samples: buffer,
      }, [buffer]);
      this.inFlight += 1;
    } catch {
      this.close(true, "The lossless link is no longer writable.");
    }
    return true;
  }

  close(notifyMain, reason) {
    if (this.closed) return;
    this.closed = true;
    try { this.link?.close(); } catch { /* closed */ }
    this.link = null;
    this.freePool.length = 0;
    if (notifyMain) {
      this.port.postMessage({ type: "mixboy:capture-failure", reason: reason || "The lossless capture stopped." });
    }
  }
}

registerProcessor("mixboy-pcm-capture", MixboyPcmCaptureProcessor);
