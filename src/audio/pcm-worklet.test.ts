/// <reference types="node" />

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { MIXBOY_PCM_TRANSPORT } from "./pcm";

class FakePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  start(): void {}
  close(): void { this.closed = true; }
}

function makeProcessor() {
  let Processor: new () => {
    port: FakePort;
    handleControl(event: { data: unknown; ports: FakePort[] }): void;
    handleBlock(message: unknown): void;
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
    queue: Array<{ data: Float32Array }>;
  };
  class FakeAudioWorkletProcessor {
    readonly port = new FakePort();
  }
  const source = readFileSync(
    resolve(process.cwd(), "public/mixboy-pcm-playback.worklet.js"),
    "utf8",
  );
  runInNewContext(source, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, constructor: typeof Processor) => { Processor = constructor; },
    sampleRate: 48_000,
    ArrayBuffer,
    Float32Array,
    Number,
  });
  const processor = new Processor!();
  const link = new FakePort();
  processor.handleControl({ data: { type: "mixboy:pcm-attach-port" }, ports: [link] });
  return { processor, link };
}

function block(sequence: number, left: number[], right: number[]) {
  const frames = left.length;
  const data = new Float32Array(frames * 2);
  data.set(left);
  data.set(right, frames);
  return {
    type: "mixboy:pcm-block",
    transport: MIXBOY_PCM_TRANSPORT,
    sequence,
    frames,
    channels: 2,
    sampleRate: 48_000,
    samples: data.buffer,
  };
}

describe("lossless PCM playback worklet", () => {
  it("preserves planar stereo Float32 bits after a two-quantum prebuffer", () => {
    const { processor, link } = makeProcessor();
    const left = [0, -0, 1 / 3, -0.999_999_9];
    const right = [0.75, -0.25, 1e-30, -1e-30];
    processor.handleBlock(block(0, left, right));
    processor.handleBlock(block(1, [0, 0, 0, 0], [0, 0, 0, 0]));
    const output = [[new Float32Array(4), new Float32Array(4)]];
    expect(processor.process([], output)).toBe(true);
    expect([...new Uint32Array(output[0][0].buffer)]).toEqual(
      [...new Uint32Array(new Float32Array(left).buffer)],
    );
    expect([...new Uint32Array(output[0][1].buffer)]).toEqual(
      [...new Uint32Array(new Float32Array(right).buffer)],
    );
    expect(link.sent).toContainEqual(expect.objectContaining({ type: "mixboy:pcm-sink-ready" }));
    expect(link.sent).toContainEqual(expect.objectContaining({ type: "mixboy:pcm-recycle" }));
  });

  it("bounds backlog to eight blocks and emits silence after underrun", () => {
    const { processor } = makeProcessor();
    for (let sequence = 0; sequence < 10; sequence += 1) {
      processor.handleBlock(block(sequence, [sequence, sequence, sequence, sequence], [0, 0, 0, 0]));
    }
    expect(processor.queue).toHaveLength(8);
    const output = [[new Float32Array(4), new Float32Array(4)]];
    processor.process([], output);
    expect([...output[0][0]]).toEqual([2, 2, 2, 2]);

    const fresh = makeProcessor().processor;
    fresh.handleBlock(block(0, [1, 1, 1, 1], [2, 2, 2, 2]));
    fresh.handleBlock(block(1, [3, 3, 3, 3], [4, 4, 4, 4]));
    fresh.process([], [[new Float32Array(4), new Float32Array(4)]]);
    fresh.process([], [[new Float32Array(4), new Float32Array(4)]]);
    const silence = [[new Float32Array(4).fill(9), new Float32Array(4).fill(9)]];
    fresh.process([], silence);
    expect([...silence[0][0], ...silence[0][1]]).toEqual(new Array(8).fill(0));
    expect(fresh.port.sent).toContainEqual({ type: "mixboy:pcm-underrun" });
  });

  it("reports a transport decode failure to the mixer thread", () => {
    const { processor, link } = makeProcessor();
    link.onmessageerror?.();
    expect(processor.port.sent).toContainEqual({
      type: "mixboy:pcm-sink-failure",
      reason: "The lossless source message could not be decoded",
    });
  });

  it("escalates a sustained empty return to pcm-starved once, and re-arms after audio resumes", () => {
    // Regression: a brief underrun re-prebuffers silently, but a SUSTAINED dead
    // return must be surfaced (once) so the master insert can fail open instead of
    // playing silence. Threshold is 250 ms; quanta here are 4 frames.
    const { processor } = makeProcessor();
    processor.handleBlock(block(0, [1, 1, 1, 1], [1, 1, 1, 1]));
    processor.handleBlock(block(1, [1, 1, 1, 1], [1, 1, 1, 1]));
    const out = () => [[new Float32Array(4), new Float32Array(4)]] as unknown as Float32Array[][];
    processor.process([], out()); // drains block 0
    processor.process([], out()); // drains block 1
    const starves = () =>
      (processor.port.sent as Array<{ type?: string }>).filter((m) => m.type === "mixboy:pcm-starved").length;
    // Below threshold: many underruns, but not yet a starve.
    for (let i = 0; i < 100; i += 1) processor.process([], out());
    expect(starves()).toBe(0);
    // Past the 250 ms window (12000 frames / 4 = 3000 quanta): one starve, latched.
    for (let i = 0; i < 3200; i += 1) processor.process([], out());
    expect(starves()).toBe(1);
    // Audio resumes → latch re-arms; a later dead route reports again.
    processor.handleBlock(block(2, [1, 1, 1, 1], [1, 1, 1, 1]));
    processor.handleBlock(block(3, [1, 1, 1, 1], [1, 1, 1, 1]));
    processor.process([], out());
    processor.process([], out());
    for (let i = 0; i < 3200; i += 1) processor.process([], out());
    expect(starves()).toBe(2);
  });

});
