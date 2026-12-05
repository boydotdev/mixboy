import { describe, expect, it, vi } from "vitest";
import {
  InlineEncoderBackend,
  PrintRecorder,
  RENDER_QUANTUM,
  alignToQuantum,
  computeBoundaryFrame,
  printFilenames,
  sanitizeWavStem,
  singleDownloadName,
  zipDownloadName,
  type PrintBus,
  type RecorderMixer,
} from "./recorder";

// --- Fakes ---------------------------------------------------------------

class FakeNode {
  readonly outgoing: FakeNode[] = [];
  gain = { value: 1 };
  connect(target: FakeNode): FakeNode {
    this.outgoing.push(target);
    return target;
  }
  disconnect(target?: FakeNode): void {
    if (!target) this.outgoing.length = 0;
    else this.outgoing.splice(0, this.outgoing.length, ...this.outgoing.filter((node) => node !== target));
  }
}

class FakePort {
  readonly posted: Array<{ type: string; [key: string]: unknown }> = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage(message: { type: string }): void {
    this.posted.push(message as { type: string });
  }
  emit(data: unknown): void {
    this.onmessage?.({ data });
  }
  last(type: string): { [key: string]: unknown } | undefined {
    return [...this.posted].reverse().find((message) => message.type === type);
  }
}

class FakeWorkletNode extends FakeNode {
  readonly port = new FakePort();
}

class FakeMixer implements RecorderMixer {
  readonly context = {
    sampleRate: 48_000,
    currentTime: 1.0,
    destination: new FakeNode() as unknown as AudioNode,
    createGain: () => new FakeNode() as unknown as GainNode,
  } as unknown as BaseAudioContext;
  readonly nodes: FakeWorkletNode[] = [];
  readonly master = new FakeNode();
  readonly channels = new Map<string, FakeNode>();

  ensureRecorderWorklet(): Promise<void> {
    return Promise.resolve();
  }
  createRecorderNode(): AudioWorkletNode {
    const node = new FakeWorkletNode();
    this.nodes.push(node);
    return node as unknown as AudioWorkletNode;
  }
  getMasterTapNode(): AudioNode {
    return this.master as unknown as AudioNode;
  }
  getChannelTapNode(channelId: string): AudioNode | undefined {
    return this.channels.get(channelId) as unknown as AudioNode | undefined;
  }
}

function stereoBlock(frames: number): { left: ArrayBuffer; right: ArrayBuffer } {
  return { left: new Float32Array(frames).buffer, right: new Float32Array(frames).buffer };
}

function wavFrameCount(buffer: ArrayBuffer): number {
  const view = new DataView(buffer);
  return view.getUint32(40, true) / 6; // stereo 24-bit → 6 bytes/frame
}

const MASTER: PrintBus = { key: "master", label: "Master", isMaster: true };

// --- Pure helpers --------------------------------------------------------

describe("frame-boundary math", () => {
  it("aligns up to the render quantum", () => {
    expect(alignToQuantum(0)).toBe(0);
    expect(alignToQuantum(1)).toBe(RENDER_QUANTUM);
    expect(alignToQuantum(RENDER_QUANTUM)).toBe(RENDER_QUANTUM);
    expect(alignToQuantum(RENDER_QUANTUM + 1)).toBe(RENDER_QUANTUM * 2);
  });

  it("returns a block-aligned boundary comfortably in the future", () => {
    const boundary = computeBoundaryFrame(48_050, 8);
    expect(boundary % RENDER_QUANTUM).toBe(0);
    expect(boundary).toBeGreaterThan(48_050);
  });
});

describe("filename helpers", () => {
  it("sanitizes labels to safe stems", () => {
    expect(sanitizeWavStem("Kick / Snare!!")).toBe("Kick-Snare");
    expect(sanitizeWavStem("   ")).toBe("stem");
    expect(sanitizeWavStem("../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeWavStem("a".repeat(200)).length).toBeLessThanOrEqual(64);
  });

  it("assigns collision-safe numbered names with master.wav", () => {
    const names = printFilenames([
      MASTER,
      { key: "a", label: "Guitar", isMaster: false },
      { key: "b", label: "Guitar", isMaster: false },
    ]);
    expect(names.map((entry) => entry.filename)).toEqual(["master.wav", "01-Guitar.wav", "02-Guitar.wav"]);
    expect(new Set(names.map((entry) => entry.filename)).size).toBe(3);
  });

  it("builds sanitized timestamped single and zip names", () => {
    expect(singleDownloadName(MASTER, "2026-07-20T19:03:22.503Z")).toBe("mixboy-master-2026-07-20T19-03-22-503Z.wav");
    expect(singleDownloadName({ key: "x", label: "Lead Vox", isMaster: false }, "2026-07-20T19:03:22.503Z"))
      .toBe("mixboy-Lead-Vox-2026-07-20T19-03-22-503Z.wav");
    expect(zipDownloadName("2026-07-20T19:03:22.503Z")).toBe("mixboy-print-2026-07-20T19-03-22-503Z.zip");
  });
});

// --- Controller ----------------------------------------------------------

describe("PrintRecorder orchestration", () => {
  it("taps the right nodes and arms every bus on one shared start frame", async () => {
    const mixer = new FakeMixer();
    mixer.channels.set("ch1", new FakeNode());
    const recorder = new PrintRecorder(mixer, { encoderBackend: new InlineEncoderBackend(), batchFrames: 128 });

    await recorder.start([MASTER, { key: "ch1", label: "Kick", isMaster: false }]);
    expect(recorder.active).toBe(true);
    expect(mixer.nodes).toHaveLength(2);

    // Master tap = master node; stem tap = the channel's fader node.
    expect(mixer.master.outgoing).toContain(mixer.nodes[0]);
    expect(mixer.channels.get("ch1")!.outgoing).toContain(mixer.nodes[1]);

    // Every recorder node feeds a *silent* sink (gain 0) that reaches destination,
    // so it keeps processing without any monitor/DIM leakage.
    for (const node of mixer.nodes) {
      const sink = node.outgoing[0] as FakeNode;
      expect(sink.gain.value).toBe(0);
      expect(sink.outgoing).toContain(mixer.context.destination as unknown as FakeNode);
    }

    const armFrames = mixer.nodes.map((node) => node.port.last("mixboy:print-arm")!.startFrame);
    expect(armFrames[0]).toBe(armFrames[1]);
    expect((armFrames[0] as number) % RENDER_QUANTUM).toBe(0);
  });

  it("encodes routed blocks into equal-length master and stem WAVs", async () => {
    const mixer = new FakeMixer();
    mixer.channels.set("ch1", new FakeNode());
    const recorder = new PrintRecorder(mixer, { encoderBackend: new InlineEncoderBackend(), batchFrames: 128 });
    await recorder.start([MASTER, { key: "ch1", label: "Kick", isMaster: false }]);

    for (const node of mixer.nodes) {
      node.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
      node.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
    }

    const stopPromise = recorder.stop();
    for (const node of mixer.nodes) node.port.emit({ type: "mixboy:print-done", totalFrames: 256 });
    const result = await stopPromise;

    expect(result.files.map((file) => file.filename)).toEqual(["master.wav", "01-Kick.wav"]);
    expect(result.sampleRate).toBe(48_000);
    for (const file of result.files) expect(wavFrameCount(file.buffer)).toBe(256);
    expect(recorder.active).toBe(false);
  });

  it("still finalizes a bus whose source was removed mid-take (fewer blocks)", async () => {
    const mixer = new FakeMixer();
    mixer.channels.set("ch1", new FakeNode());
    const recorder = new PrintRecorder(mixer, { encoderBackend: new InlineEncoderBackend(), batchFrames: 128 });
    await recorder.start([MASTER, { key: "ch1", label: "Kick", isMaster: false }]);

    // Master keeps running; the stem's tap is removed after one block.
    mixer.nodes[0]!.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
    mixer.nodes[0]!.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
    mixer.nodes[1]!.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
    mixer.channels.get("ch1")!.disconnect(); // simulate removeChannel disconnecting the fader

    const stopPromise = recorder.stop();
    for (const node of mixer.nodes) node.port.emit({ type: "mixboy:print-done", totalFrames: 0 });
    const result = await stopPromise;

    // Both buses produced valid files; teardown left the take intact.
    expect(result.files).toHaveLength(2);
    expect(wavFrameCount(result.files[0]!.buffer)).toBe(256);
    expect(recorder.active).toBe(false);
  });

  it("tears taps and the silent sink down on stop, leaving the monitor path alone", async () => {
    const mixer = new FakeMixer();
    const recorder = new PrintRecorder(mixer, { encoderBackend: new InlineEncoderBackend() });
    await recorder.start([MASTER]);
    const node = mixer.nodes[0]!;
    const sink = node.outgoing[0] as FakeNode;

    const stopPromise = recorder.stop();
    node.port.emit({ type: "mixboy:print-done", totalFrames: 0 });
    await stopPromise;

    expect(mixer.master.outgoing).not.toContain(node); // tap disconnected
    expect(node.outgoing).toHaveLength(0);
    expect(sink.outgoing).toHaveLength(0); // sink→destination removed
  });

  it("fires the size-limit hook once and keeps the take for saving", async () => {
    const mixer = new FakeMixer();
    const onLimit = vi.fn();
    const recorder = new PrintRecorder(mixer, {
      encoderBackend: new InlineEncoderBackend(),
      maxTotalBytes: 128 * 6 * 2, // room for ~2 blocks of a single bus
      batchFrames: 128,
      onLimit,
    });
    await recorder.start([MASTER]);
    for (let i = 0; i < 5; i += 1) {
      mixer.nodes[0]!.port.emit({ type: "mixboy:print-block", ...stereoBlock(128), frames: 128 });
    }
    expect(onLimit).toHaveBeenCalledTimes(1);

    const stopPromise = recorder.stop();
    mixer.nodes[0]!.port.emit({ type: "mixboy:print-done", totalFrames: 0 });
    const result = await stopPromise;
    expect(result.files).toHaveLength(1);
  });

  it("cancel discards the take and restores the graph", async () => {
    const mixer = new FakeMixer();
    const backend = new InlineEncoderBackend();
    const abort = vi.spyOn(backend, "abort");
    const recorder = new PrintRecorder(mixer, { encoderBackend: backend });
    await recorder.start([MASTER]);
    const node = mixer.nodes[0]!;

    recorder.cancel();
    expect(abort).toHaveBeenCalled();
    expect(node.port.last("mixboy:print-close")).toBeDefined();
    expect(mixer.master.outgoing).not.toContain(node);
    expect(recorder.active).toBe(false);
  });

  it("refuses to start with no buses selected", async () => {
    const recorder = new PrintRecorder(new FakeMixer(), { encoderBackend: new InlineEncoderBackend() });
    await expect(recorder.start([])).rejects.toThrow(/at least/i);
  });
});
