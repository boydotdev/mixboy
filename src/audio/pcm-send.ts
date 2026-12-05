import {
  isCaptureControlMessage,
  newPcmStreamId,
  pcmStreamDescription,
  type PcmStreamDescription,
} from "./pcm";

export const PCM_CAPTURE_WORKLET_URL = "/mixboy-pcm-capture.worklet.js";

export interface PcmSendEvents {
  onLive(): void;
  onMismatch(info: { sinkRate: number; sourceRate: number }): void;
  onStall(): void;
  onFailure(reason: string): void;
}

export interface PcmSendHandle {
  readonly remotePort: MessagePort;
  readonly description: PcmStreamDescription;
}

/** Owns one render-thread PCM capture link from a stable MixBoy aux bus. */
export class PcmSendLink {
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private closed = false;
  private opened = false;

  constructor(
    private readonly context: AudioContext,
    private readonly source: AudioNode,
    private readonly loadWorklet: (url: string) => Promise<void>,
    private readonly events: PcmSendEvents,
  ) {}

  async open(): Promise<PcmSendHandle> {
    if (this.opened) throw new Error("This PCM send was already opened.");
    this.opened = true;
    await this.loadWorklet(PCM_CAPTURE_WORKLET_URL);
    if (this.closed) throw new Error("The PCM send closed before it opened.");

    const node = new AudioWorkletNode(this.context, "mixboy-pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
    });
    this.node = node;
    node.port.onmessage = (event) => this.handleControl(event.data);

    const sink = this.context.createGain();
    sink.gain.value = 0;
    this.sink = sink;
    this.source.connect(node);
    node.connect(sink).connect(this.context.destination);

    const channel = new MessageChannel();
    node.port.postMessage({ type: "mixboy:capture-attach-link", port: channel.port1 }, [channel.port1]);
    const streamId = newPcmStreamId();
    return {
      remotePort: channel.port2,
      description: pcmStreamDescription(streamId, this.context.sampleRate),
    };
  }

  private handleControl(data: unknown): void {
    if (this.closed || !isCaptureControlMessage(data)) return;
    if (data.type === "mixboy:capture-live") this.events.onLive();
    else if (data.type === "mixboy:capture-mismatch") {
      this.events.onMismatch({ sinkRate: data.sinkRate, sourceRate: data.sourceRate });
    } else if (data.type === "mixboy:capture-stall") this.events.onStall();
    else this.events.onFailure(data.reason);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const node = this.node;
    this.node = null;
    if (node) {
      try { node.port.postMessage({ type: "mixboy:capture-close" }); } catch { /* closed */ }
      node.port.onmessage = null;
      try { this.source.disconnect(node); } catch { /* disconnected */ }
      try { node.disconnect(); } catch { /* disconnected */ }
      node.port.close();
    }
    if (this.sink) {
      try { this.sink.disconnect(); } catch { /* disconnected */ }
      this.sink = null;
    }
  }
}
