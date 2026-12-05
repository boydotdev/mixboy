import { describe, expect, it, vi } from "vitest";
import {
  MAX_FADER_DB,
  MIN_FADER_DB,
  auxSendGain,
  dbToGain,
  gainToDb,
  meterFromSamples,
  sourceStatusFromTracks,
  shouldChannelPass,
  MixerEngine,
} from "./mixer";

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
  connect(target: FakeNode) { this.connections.push(target); return target; }
  disconnect(target?: FakeNode) {
    if (!target) this.connections.length = 0;
    else this.connections.splice(0, this.connections.length, ...this.connections.filter((node) => node !== target));
  }
  start() {}
  stop() {}
  getFloatTimeDomainData(target: Float32Array) { target.fill(0); }
}

function topologyContext() {
  const oscillators: FakeNode[] = [];
  const bufferSources: FakeNode[] = [];
  const gains: FakeNode[] = [];
  const analysers: FakeNode[] = [];
  const destination = new FakeNode();
  const context = {
    currentTime: 0,
    sampleRate: 48_000,
    state: "running",
    destination,
    audioWorklet: { addModule: async () => undefined },
    createGain: () => {
      const node = new FakeNode();
      gains.push(node);
      return node;
    },
    createStereoPanner: () => new FakeNode(),
    createDynamicsCompressor: () => new FakeNode(),
    createAnalyser: () => {
      const node = new FakeNode();
      analysers.push(node);
      return node;
    },
    createMediaStreamDestination: () => Object.assign(new FakeNode(), { stream: {} }),
    createOscillator: () => {
      const node = new FakeNode();
      oscillators.push(node);
      return node;
    },
    createBufferSource: () => {
      const node = Object.assign(new FakeNode(), { buffer: null, loop: false, onended: null as (() => void) | null });
      bufferSources.push(node);
      return node;
    },
    decodeAudioData: async () => ({ duration: 8 }),
    resume: async () => undefined,
    close: async () => undefined,
  };
  return { context: context as unknown as AudioContext, oscillators, bufferSources, gains, analysers };
}

describe("mixer level helpers", () => {
  it("maps unity and useful dB values", () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
    expect(dbToGain(MIN_FADER_DB)).toBe(0);
    expect(gainToDb(1)).toBe(0);
    expect(gainToDb(2)).toBe(MAX_FADER_DB);
  });

  it("implements mute and global solo gating", () => {
    expect(shouldChannelPass({ muted: false, solo: false }, false)).toBe(true);
    expect(shouldChannelPass({ muted: true, solo: true }, true)).toBe(false);
    expect(shouldChannelPass({ muted: false, solo: false }, true)).toBe(false);
    expect(shouldChannelPass({ muted: false, solo: true }, true)).toBe(true);
  });

  it("normalizes multi-track Fx sends and keeps an empty send silent", () => {
    expect(auxSendGain(0)).toBe(0);
    expect(auxSendGain(1)).toBe(1);
    expect(auxSendGain(2)).toBe(0.5);
    expect(auxSendGain(4)).toBe(0.25);
  });

  it("taps gated pre-fader audio into two independent Fx buses", () => {
    const { context, oscillators } = topologyContext();
    const mixer = new MixerEngine(context);
    const one = mixer.addTone(220);
    const two = mixer.addTone(440);

    expect(mixer.setAuxSendSources("fx-a", [one.id, two.id])).toEqual([one.id, two.id]);
    expect(mixer.setAuxSendSources("fx-b", [one.id])).toEqual([one.id]);
    expect(mixer.getAuxSendSources("fx-a")).toEqual([one.id, two.id]);
    expect(mixer.getAuxSendSources("fx-b")).toEqual([one.id]);

    // oscillator → source gain → input → trim → pan → gate → fader. The send
    // links branch from the gate, so faders remain dry-only while mute/solo gate
    // both dry and inserted paths. Track one feeds two independent send links.
    const input = oscillators[0]!.connections[0]!.connections[0]!;
    const trim = input.connections[0]!;
    const pan = trim.connections[0]!;
    const gate = pan.connections[0]!;
    const fader = gate.connections[0]!;
    expect(gate.connections).toHaveLength(3);
    expect(fader.connections).toHaveLength(1);

    mixer.updateChannel(one.id, { faderDb: -24 });
    expect(gate.gain.value).toBe(1);
    mixer.updateChannel(one.id, { muted: true });
    expect(gate.gain.value).toBe(0);
  });

  it("keeps a multi-track source live while any track is audible", () => {
    expect(sourceStatusFromTracks([{ muted: false, readyState: "live" }])).toBe("live");
    expect(sourceStatusFromTracks([
      { muted: true, readyState: "live" },
      { muted: false, readyState: "live" },
    ])).toBe("live");
    expect(sourceStatusFromTracks([{ muted: true, readyState: "live" }])).toBe("muted");
    expect(sourceStatusFromTracks([{ muted: false, readyState: "ended" }])).toBe("ended");
  });

  it("starts and stops every file deck from the global transport without touching tones", async () => {
    const { context, bufferSources } = topologyContext();
    const mixer = new MixerEngine(context);
    const file = (name: string) => ({ name, arrayBuffer: async () => new ArrayBuffer(8) }) as File;
    const one = await mixer.addFile(file("one.wav"));
    const two = await mixer.addFile(file("two.wav"));
    mixer.addTone();

    expect(mixer.setFilesPlaying(true).map(({ id, playing }) => ({ id, playing }))).toEqual([
      { id: one.id, playing: true },
      { id: two.id, playing: true },
    ]);
    expect(bufferSources).toHaveLength(2);
    expect(mixer.setFilesPlaying(true)).toHaveLength(2);
    expect(bufferSources).toHaveLength(2);
    expect(mixer.setFilesPlaying(false, true).every(({ playing }) => playing === false)).toBe(true);
  });

  it("calculates peak, RMS, and clip state", () => {
    const reading = meterFromSamples(new Float32Array([0.5, -0.5, 1, -1]));
    expect(reading.peak).toBe(1);
    expect(reading.rms).toBeCloseTo(Math.sqrt(0.625), 5);
    expect(reading.clipped).toBe(true);
  });
});

describe("PRINT recorder tap topology", () => {
  it("taps the master post-limiter and pre-DIM, never a MediaStream destination", () => {
    const { context, oscillators } = topologyContext();
    const mediaDest = vi.fn();
    (context as unknown as { createMediaStreamDestination: unknown }).createMediaStreamDestination = mediaDest;
    const mixer = new MixerEngine(context);
    const channel = mixer.addTone(220);

    // Trace the strip: osc → gain → input → trim → panner → gate → fader → analyser → sum.
    const srcGain = oscillators[0]!.connections[0]!;
    const input = srcGain.connections[0]!;
    const trim = input.connections[0]!;
    const panner = trim.connections[0]!;
    const gate = panner.connections[0]!;
    const fader = gate.connections[0]!;
    const stripAnalyser = fader.connections[0]!;
    const sum = stripAnalyser.connections[0]!;

    // The stem tap is the fader output: post-gate (mute/solo), post-fader, pre-sum.
    expect(mixer.getChannelTapNode(channel.id)).toBe(fader);
    expect(gate.connections[0]).toBe(fader);

    // The master tap is downstream of the limiter:
    // sum → master → masterDry → limiter → masterAnalyser.
    const master = sum.connections[0]!;
    const masterDry = master.connections[0]!;
    const limiter = masterDry.connections[0]!;
    const masterTap = limiter.connections[0]!;
    expect(mixer.getMasterTapNode()).toBe(masterTap);

    // The tap is pre-DIM/pre-monitor: it reaches hardware ONLY through the DIM gate,
    // and is never wired straight to the destination.
    expect(masterTap.connections).toHaveLength(1);
    const dimGate = masterTap.connections[0]!;
    expect(dimGate.connections).toContain(context.destination);
    expect(masterTap.connections).not.toContain(context.destination);

    // The old MediaStreamAudioDestination recording path is gone.
    expect(mediaDest).not.toHaveBeenCalled();
  });

  it("returns undefined for an unknown channel tap", () => {
    const { context } = topologyContext();
    const mixer = new MixerEngine(context);
    expect(mixer.getChannelTapNode("nope")).toBeUndefined();
  });
});

describe("master FX insert topology + crossfade", () => {
  /** Resolve the sum/master/masterDry/limiter/masterInsertReturn nodes by tracing. */
  function masterGraph(mixer: MixerEngine, gains: FakeNode[], oscillators: FakeNode[]) {
    mixer.addTone(220);
    const srcGain = oscillators[0]!.connections[0]!;
    const input = srcGain.connections[0]!;
    const stripAnalyser = input.connections[0]!.connections[0]!.connections[0]!.connections[0]!.connections[0]!;
    const sum = stripAnalyser.connections[0]!;
    const master = sum.connections[0]!;
    const masterDry = master.connections[0]!;
    const limiter = masterDry.connections[0]!;
    const feedingLimiter = gains.filter((g) => g.connections.includes(limiter));
    const masterInsertReturn = feedingLimiter.find((g) => g !== masterDry)!;
    return { sum, master, masterDry, limiter, masterInsertReturn, stripAnalyser };
  }

  it("straddles the limiter with a dry sum and a pre-limiter insert return", () => {
    const { context, gains, oscillators } = topologyContext();
    const mixer = new MixerEngine(context);
    const { master, masterDry, limiter, masterInsertReturn } = masterGraph(mixer, gains, oscillators);

    // sum → master → masterDry → limiter, and masterInsertReturn → limiter.
    expect(master.connections).toContain(masterDry);
    expect(masterDry.connections).toEqual([limiter]);
    expect(masterInsertReturn.connections).toEqual([limiter]);
    // Fully dry at rest: the return contributes nothing until engaged.
    expect(masterDry.gain.value).toBe(1);
    expect(masterInsertReturn.gain.value).toBe(0);
    expect(mixer.isMasterInsertEngaged()).toBe(false);
    expect(mixer.getMasterInsertChannel()).toBeNull();

    // The processed return reaches the limiter, so the master meter / PRINT tap
    // (post-limiter) capture the processed, limited master when engaged.
    const masterTap = limiter.connections[0]!;
    expect(mixer.getMasterTapNode()).toBe(masterTap);
    expect(masterInsertReturn.connections[0]).toBe(limiter);
  });

  it("engages and fails open with an equal-time dry/wet crossfade", () => {
    const { context, gains, oscillators } = topologyContext();
    const mixer = new MixerEngine(context);
    const { masterDry, masterInsertReturn } = masterGraph(mixer, gains, oscillators);

    mixer.engageMasterInsert();
    expect(masterDry.gain.value).toBe(0);
    expect(masterInsertReturn.gain.value).toBe(1);
    expect(mixer.isMasterInsertEngaged()).toBe(true);

    mixer.disengageMasterInsert();
    expect(masterDry.gain.value).toBe(1);
    expect(masterInsertReturn.gain.value).toBe(0);
    expect(mixer.isMasterInsertEngaged()).toBe(false);
  });

  it("drops the insert return strip out of the master sum and restores it", () => {
    const { context, gains, analysers, oscillators } = topologyContext();
    const mixer = new MixerEngine(context);
    const { sum } = masterGraph(mixer, gains, oscillators);
    const channel = mixer.addSuiteChannel("suite:s1", "FxBoy", "");
    // The suite strip's analyser is the last one created (after master + tone).
    const suiteAnalyser = analysers[analysers.length - 1]!;
    expect(suiteAnalyser.connections).toContain(sum);

    mixer.setMasterInsertChannel(channel.id);
    // The designated strip must not sum into the master it processes (no cycle).
    expect(mixer.getMasterInsertChannel()).toBe(channel.id);
    expect(suiteAnalyser.connections).not.toContain(sum);

    mixer.setMasterInsertChannel(null);
    expect(mixer.getMasterInsertChannel()).toBeNull();
    expect(suiteAnalyser.connections).toContain(sum);
  });

  it("fails open and forgets the designation when the insert strip is removed", () => {
    const { context, gains, oscillators } = topologyContext();
    const mixer = new MixerEngine(context);
    const { masterDry, masterInsertReturn } = masterGraph(mixer, gains, oscillators);
    const channel = mixer.addSuiteChannel("suite:s1", "FxBoy", "");
    mixer.setMasterInsertChannel(channel.id);
    mixer.engageMasterInsert();
    expect(mixer.isMasterInsertEngaged()).toBe(true);

    mixer.removeChannel(channel.id);
    expect(mixer.getMasterInsertChannel()).toBeNull();
    expect(mixer.isMasterInsertEngaged()).toBe(false);
    expect(masterDry.gain.value).toBe(1);
    expect(masterInsertReturn.gain.value).toBe(0);
  });
});
