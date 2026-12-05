/// <reference types="node" />

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

class FakePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;
  postMessage(message: unknown): void { this.sent.push(message); }
  start(): void {}
  close(): void { this.closed = true; }
  deliver(data: unknown): void { this.onmessage?.({ data }); }
}

function makeProcessor() {
  let Processor: new () => {
    port: FakePort;
    handleControl(event: { data: unknown; ports: FakePort[] }): void;
    process(inputs: Float32Array[][]): boolean;
    inFlight: number;
  };
  class FakeAudioWorkletProcessor { readonly port = new FakePort(); }
  const source = readFileSync(resolve(process.cwd(), "public/mixboy-pcm-capture.worklet.js"), "utf8");
  runInNewContext(source, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, constructor: typeof Processor) => { Processor = constructor; },
    sampleRate: 48_000,
    ArrayBuffer,
    Float32Array,
  });
  const processor = new Processor!();
  const link = new FakePort();
  processor.handleControl({ data: { type: "mixboy:capture-attach-link" }, ports: [link] });
  link.deliver({ type: "mixboy:pcm-sink-ready", sampleRate: 48_000, channels: 2 });
  return { processor, link };
}

describe("lossless PCM insert capture worklet", () => {
  it("packs planar stereo blocks and waits for the exact sink handshake", () => {
    const { processor, link } = makeProcessor();
    expect(processor.port.sent).toContainEqual({ type: "mixboy:capture-live" });
    processor.process([[
      new Float32Array([0.25, -0.5]),
      new Float32Array([0.75, -1]),
    ]]);
    const block = link.sent[0] as { type: string; frames: number; samples: ArrayBuffer };
    expect(block.type).toBe("mixboy:pcm-block");
    expect(block.frames).toBe(2);
    expect([...new Float32Array(block.samples)]).toEqual([0.25, -0.5, 0.75, -1]);
  });

  it("bounds outstanding blocks instead of allocating without limit", () => {
    const { processor, link } = makeProcessor();
    const input = [[new Float32Array(128), new Float32Array(128)]];
    for (let index = 0; index < 20; index += 1) processor.process(input);
    expect(link.sent).toHaveLength(8);
    expect(processor.inFlight).toBe(8);
  });
});
