import { describe, expect, it, vi } from "vitest";
import { MixerEngine, type ChannelSettings } from "./mixer";

class FakeParam {
  value = 0;
  cancelScheduledValues() {}
  setTargetAtTime(value: number) { this.value = value; }
}

class FakeNode {
  readonly connections: FakeNode[] = [];
  readonly gain = new FakeParam();
  readonly pan = new FakeParam();
  readonly frequency = new FakeParam();
  readonly threshold = new FakeParam();
  readonly knee = new FakeParam();
  readonly ratio = new FakeParam();
  readonly attack = new FakeParam();
  readonly release = new FakeParam();
  fftSize = 0;
  smoothingTimeConstant = 0;
  type = "sine";
  started = 0;
  stopped = 0;
  connect(target: FakeNode) { this.connections.push(target); return target; }
  disconnect() { this.connections.length = 0; }
  start() { this.started += 1; }
  stop() { this.stopped += 1; }
  getFloatTimeDomainData(target: Float32Array) { target.fill(0); }
}

function fakeContext() {
  const oscillators: FakeNode[] = [];
  const streamSources: FakeNode[] = [];
  const context = {
    currentTime: 0,
    sampleRate: 48_000,
    state: "running",
    destination: new FakeNode(),
    audioWorklet: { addModule: async () => undefined },
    createGain: () => new FakeNode(),
    createStereoPanner: () => new FakeNode(),
    createDynamicsCompressor: () => new FakeNode(),
    createAnalyser: () => new FakeNode(),
    createMediaStreamDestination: () => Object.assign(new FakeNode(), { stream: {} }),
    createMediaStreamSource: () => {
      const node = new FakeNode();
      streamSources.push(node);
      return node;
    },
    createOscillator: () => {
      const node = new FakeNode();
      oscillators.push(node);
      return node;
    },
    createBufferSource: () => Object.assign(new FakeNode(), { buffer: null, loop: false, onended: null as (() => void) | null }),
    resume: async () => undefined,
    close: async () => undefined,
  };
  return { context: context as unknown as AudioContext, oscillators, streamSources };
}

const SETTINGS: ChannelSettings = { name: "Restored", trimDb: 6, faderDb: -12, pan: 0.5, muted: true, solo: false };
const fakeBuffer = (duration: number) => ({ duration }) as AudioBuffer;

describe("mixer restore primitives", () => {
  it("restores a file channel at a stable id, paused at its playhead, without autoplay", () => {
    const { context } = fakeContext();
    const mixer = new MixerEngine(context);
    const original = new ArrayBuffer(16);
    const snapshot = mixer.restoreFileChannel(
      "file-1",
      SETTINGS,
      { filename: "kick.wav", mime: "audio/wav", bytes: original, loop: true, playheadSeconds: 2 },
      fakeBuffer(8),
    );

    expect(snapshot.id).toBe("file-1");
    expect(snapshot.kind).toBe("file");
    expect(snapshot.playing).toBe(false); // never autoplays
    expect(snapshot.loop).toBe(true);
    expect(snapshot.trimDb).toBe(6);
    expect(snapshot.faderDb).toBe(-12);
    expect(snapshot.pan).toBe(0.5);
    expect(snapshot.muted).toBe(true);

    const deck = mixer.getFileSource("file-1");
    expect(deck?.bytes).toBe(original);
    expect(deck?.filename).toBe("kick.wav");
    expect(deck?.loop).toBe(true);
    expect(deck?.playheadSeconds).toBe(2); // paused offset preserved
  });

  it("clamps a playhead beyond the buffer duration", () => {
    const { context } = fakeContext();
    const mixer = new MixerEngine(context);
    mixer.restoreFileChannel(
      "file-2",
      SETTINGS,
      { filename: "x.wav", mime: "audio/wav", bytes: new ArrayBuffer(4), loop: false, playheadSeconds: 999 },
      fakeBuffer(4),
    );
    expect(mixer.getFileSource("file-2")!.playheadSeconds).toBeCloseTo(3.999, 2);
  });

  it("restores a tone unstarted and only starts on an explicit gesture", () => {
    const { context, oscillators } = fakeContext();
    const mixer = new MixerEngine(context);
    const snapshot = mixer.restoreToneChannel("tone-1", { ...SETTINGS, name: "Tone" }, 330);

    expect(snapshot.status).toBe("waiting");
    expect(oscillators).toHaveLength(0); // no oscillator until a gesture — no autoplay
    expect(mixer.getToneFrequency("tone-1")).toBe(330);

    const started = mixer.startRestoredTone("tone-1");
    expect(started.status).toBe("live");
    expect(oscillators).toHaveLength(1);
    expect(oscillators[0].started).toBe(1);
    expect(oscillators[0].frequency.value).toBe(330);
    // Idempotent: starting again does not create a second oscillator.
    mixer.startRestoredTone("tone-1");
    expect(oscillators).toHaveLength(1);
  });

  it("restores a waiting placeholder that later accepts a stream without losing settings or order", () => {
    const originalMediaStream = (globalThis as { MediaStream?: unknown }).MediaStream;
    (globalThis as { MediaStream?: unknown }).MediaStream = class {
      constructor(public tracks: unknown[]) {}
    };
    try {
      const { context } = fakeContext();
      const mixer = new MixerEngine(context);
      mixer.restoreWaitingChannel("dev-1", "device", { ...SETTINGS, name: "Mic" }, "Reconnect this input");
      mixer.restoreToneChannel("tone-1", { ...SETTINGS, name: "Tone" }, 440);

      const waiting = mixer.getChannel("dev-1")!;
      expect(waiting.status).toBe("waiting");
      expect(waiting.name).toBe("Mic");
      expect(waiting.faderDb).toBe(-12);
      expect(mixer.getSnapshots().map((c) => c.id)).toEqual(["dev-1", "tone-1"]); // order preserved

      const track = Object.assign(new EventTarget(), { id: "t1", readyState: "live", muted: false, stop: vi.fn() }) as unknown as MediaStreamTrack;
      mixer.attachTrack("dev-1", track);

      const live = mixer.getChannel("dev-1")!;
      expect(live.status).toBe("live"); // accepted the replacement stream
      expect(live.name).toBe("Mic"); // settings intact
      expect(live.faderDb).toBe(-12);
      expect(mixer.getSnapshots().map((c) => c.id)).toEqual(["dev-1", "tone-1"]); // still in order
    } finally {
      (globalThis as { MediaStream?: unknown }).MediaStream = originalMediaStream;
    }
  });

  it("refuses to reuse an existing stable id", () => {
    const { context } = fakeContext();
    const mixer = new MixerEngine(context);
    mixer.restoreToneChannel("dup", SETTINGS, 440);
    expect(() => mixer.restoreToneChannel("dup", SETTINGS, 441)).toThrowError(/already exists/);
  });

  it("reconnects a restored placeholder in place, owning every stream track", () => {
    const originalMediaStream = (globalThis as { MediaStream?: unknown }).MediaStream;
    (globalThis as { MediaStream?: unknown }).MediaStream = class {
      constructor(public tracks: unknown[]) {}
    };
    try {
      const { context } = fakeContext();
      const mixer = new MixerEngine(context);
      mixer.restoreWaitingChannel("comp-1", "computer", { ...SETTINGS, name: "Tab" });

      const audio = Object.assign(new EventTarget(), { id: "a", kind: "audio", readyState: "live", muted: false, stop: vi.fn() }) as unknown as MediaStreamTrack;
      const video = Object.assign(new EventTarget(), { id: "v", kind: "video", readyState: "live", muted: false, stop: vi.fn() }) as unknown as MediaStreamTrack;
      const stream = {
        getAudioTracks: () => [audio],
        getTracks: () => [audio, video],
      } as unknown as MediaStream;

      const snapshot = mixer.attachStream("comp-1", stream, "Reconnected computer/tab capture");
      expect(snapshot.status).toBe("live");
      expect(snapshot.detail).toBe("Reconnected computer/tab capture");
      expect(mixer.getSnapshots().map((c) => c.id)).toEqual(["comp-1"]); // reused, not appended

      // Removing the strip stops the screen-capture video track too (no leak).
      mixer.removeChannel("comp-1");
      expect(video.stop).toHaveBeenCalledTimes(1);
      expect(audio.stop).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { MediaStream?: unknown }).MediaStream = originalMediaStream;
    }
  });

  it("rejects an audio-less reconnect stream without disturbing the placeholder", () => {
    const { context } = fakeContext();
    const mixer = new MixerEngine(context);
    mixer.restoreWaitingChannel("dev-1", "device", { ...SETTINGS, name: "Mic" });
    const stream = { getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    expect(() => mixer.attachStream("dev-1", stream)).toThrowError(/did not provide an audio track/);
    expect(mixer.getChannel("dev-1")?.status).toBe("waiting"); // untouched
  });
});
