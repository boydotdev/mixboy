import { describe, expect, it, vi } from "vitest";
import {
  MIXBOY_INSERT_PROTOCOL,
  MIXBOY_PROTOCOL,
  configForSource,
  SuiteBridgeReceiver,
  type BridgeEvent,
} from "./bridge";
import { MIXBOY_PCM_TRANSPORT } from "./pcm";

/**
 * State-machine + adversarial coverage for the master-bus FxBoy insert. The mixer
 * is a structural fake so these stay pure; audio-graph topology is covered in
 * mixer.test.ts and the real round-trip in the two-app e2e.
 */

interface FakeMixer {
  openMasterInsertSendEvents: unknown;
  [key: string]: unknown;
}

function makeMixer(): FakeMixer {
  const mixer: FakeMixer = {
    openMasterInsertSendEvents: null,
    addSuiteChannel: vi.fn(),
    createAuxSend: vi.fn(),
    removeAuxSend: vi.fn(),
    closeAuxSend: vi.fn(),
    setChannelStatus: vi.fn(),
    attachPcmStream: vi.fn().mockResolvedValue(undefined),
    detachPcmStream: vi.fn(),
    removeChannel: vi.fn(),
    setAuxSendSources: vi.fn((_: string, ids: string[]) => ids),
    getAuxSendSources: vi.fn(() => ["tone:one"]),
    openAuxPcmSend: vi.fn(async () => ({
      remotePort: { close: vi.fn() } as unknown as MessagePort,
      description: { transport: MIXBOY_PCM_TRANSPORT, streamId: "aux-insert-1", sampleRate: 48_000, channels: 2 },
    })),
    setMasterInsertChannel: vi.fn(),
    engageMasterInsert: vi.fn(),
    disengageMasterInsert: vi.fn(),
    closeMasterInsertSend: vi.fn(),
    getMasterInsertChannel: vi.fn(() => null),
    isMasterInsertEngaged: vi.fn(() => false),
  };
  mixer.openMasterInsertSend = vi.fn(async (events: unknown) => {
    mixer.openMasterInsertSendEvents = events;
    return {
      remotePort: { close: vi.fn() } as unknown as MessagePort,
      description: { transport: MIXBOY_PCM_TRANSPORT, streamId: "master-insert-1", sampleRate: 48_000, channels: 2 },
    };
  });
  return mixer;
}

const ORIGIN = "https://fx.boy.dev";

function post(target: unknown, data: unknown, ports: MessagePort[] = []): void {
  window.dispatchEvent(new MessageEvent("message", { data, origin: ORIGIN, source: target as Window, ports }));
}

/** Drive one FxBoy session all the way to an established per-track insert. */
async function establishFx(sessionId = "fx-one") {
  const mixer = makeMixer();
  const events: BridgeEvent[] = [];
  const receiver = new SuiteBridgeReceiver(mixer as never, (event) => events.push(event));
  const postMessage = vi.fn();
  const target = { postMessage } as unknown as Window;
  receiver.connectSuite(configForSource("fxboy")!, target, ORIGIN, sessionId);

  post(target, {
    protocol: MIXBOY_PROTOCOL,
    type: "mixboy:pcm-open",
    sessionId,
    sourceId: "fxboy",
    transport: MIXBOY_PCM_TRANSPORT,
    streamId: "fx-return",
    sampleRate: 48_000,
    channels: 2,
  }, [{ close: vi.fn() } as unknown as MessagePort]);
  await vi.waitFor(() => expect(mixer.openAuxPcmSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
  post(target, {
    protocol: MIXBOY_INSERT_PROTOCOL,
    type: "mixboy:insert-ready",
    sessionId,
    sourceId: "fxboy",
    transport: MIXBOY_PCM_TRANSPORT,
    streamId: "aux-insert-1",
  });
  await vi.waitFor(() =>
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "fx-return" }),
      ORIGIN,
    ),
  );
  return { mixer, receiver, target, postMessage, events, sessionId };
}

function lastMasterState(events: BridgeEvent[]): string | undefined {
  const masterEvents = events.filter((event) => event.type === "master-insert");
  return (masterEvents[masterEvents.length - 1] as { state?: string } | undefined)?.state;
}

describe("master insert — designation + adversarial guards", () => {
  it("rejects a non-FxBoy or unknown session as the master insert", async () => {
    const { receiver } = await establishFx();
    expect(receiver.setMasterInsert("does-not-exist")).toEqual({ ok: false, reason: expect.any(String) });
    receiver.destroy();
  });

  it("locks per-track source selection while a session is the master insert", async () => {
    const { receiver, mixer, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    (mixer.setAuxSendSources as ReturnType<typeof vi.fn>).mockClear();
    const result = receiver.setFxInsertSources(sessionId, ["tone:two"]);
    // The master insert cannot select any per-track source (no cycle possible).
    expect(mixer.setAuxSendSources).not.toHaveBeenCalled();
    expect(result).toEqual(["tone:one"]);
    receiver.destroy();
  });
});

describe("master insert — engage state machine", () => {
  it("swaps an established per-track session to the master bus, click-free", async () => {
    const { receiver, mixer, target, postMessage, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);

    // Return diverted to the master bus; strip dropped from the sum; per-track
    // aux send replaced by the dedicated master-bus send.
    expect(mixer.setMasterInsertChannel).toHaveBeenCalledWith("suite:fx-one");
    expect(mixer.closeAuxSend).toHaveBeenCalledWith(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:insert-open", bus: "master", streamId: "master-insert-1" }),
      ORIGIN,
      expect.any(Array),
    );
    // Not engaged until FxBoy accepts the master-bus input.
    expect(mixer.engageMasterInsert).not.toHaveBeenCalled();
    void postMessage;

    post(target, {
      protocol: MIXBOY_INSERT_PROTOCOL,
      type: "mixboy:insert-ready",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "master-insert-1",
    });
    await vi.waitFor(() => expect(mixer.engageMasterInsert as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    expect(lastMasterState(events)).toBe("engaged");
    receiver.destroy();
  });

  it("fails open to the dry master on a sample-rate mismatch, with retry", async () => {
    const { receiver, mixer, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    const insertEvents = mixer.openMasterInsertSendEvents as {
      onMismatch: (rates: { sinkRate: number; sourceRate: number }) => void;
    };
    insertEvents.onMismatch({ sinkRate: 44_100, sourceRate: 48_000 });

    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(mixer.closeMasterInsertSend).toHaveBeenCalled();
    expect(mixer.setMasterInsertChannel).toHaveBeenLastCalledWith(null);
    expect(lastMasterState(events)).toBe("failed");
    expect(events).toContainEqual(expect.objectContaining({ type: "error" }));
    receiver.destroy();
  });

  it("fails open when FxBoy rejects the master-bus input", async () => {
    const { receiver, mixer, target, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    post(target, {
      protocol: MIXBOY_INSERT_PROTOCOL,
      type: "mixboy:insert-reject",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "master-insert-1",
      reason: "FxBoy is at a different sample rate.",
    });
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(lastMasterState(events)).toBe("failed");
    receiver.destroy();
  });

  it("fails open when the processed return is lost", async () => {
    const { receiver, mixer, target, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() =>
      expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
    );
    post(target, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "fx-return",
    });
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(lastMasterState(events)).toBe("failed");
    receiver.destroy();
  });
});

describe("master insert — switching, off, bypass, reconnect", () => {
  it("switches between instances transactionally (previous fails open first)", async () => {
    const { receiver, mixer, sessionId } = await establishFx("fx-one");
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    (mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).mockClear();

    // A second FxBoy that is not yet connected; switching to it disengages the first.
    receiver.connectSuite(configForSource("fxboy")!, { postMessage: vi.fn() } as unknown as Window, ORIGIN, "fx-two");
    receiver.setMasterInsert("fx-two");
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(receiver.getMasterInsert()).toBe("fx-two");
    receiver.destroy();
  });

  it("turns off cleanly to the dry master", async () => {
    const { receiver, mixer, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    (mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).mockClear();
    receiver.setMasterInsert(null);
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(mixer.closeMasterInsertSend).toHaveBeenCalled();
    expect(receiver.getMasterInsert()).toBeNull();
    expect(lastMasterState(events)).toBe("off");
    receiver.destroy();
  });

  it("bypasses to the dry master and re-engages without tearing the route down", async () => {
    const { receiver, mixer, target, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    post(target, {
      protocol: MIXBOY_INSERT_PROTOCOL,
      type: "mixboy:insert-ready",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "master-insert-1",
    });
    await vi.waitFor(() => expect(mixer.engageMasterInsert as ReturnType<typeof vi.fn>).toHaveBeenCalled());

    (mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).mockClear();
    (mixer.engageMasterInsert as ReturnType<typeof vi.fn>).mockClear();
    receiver.setMasterInsertBypass(true);
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(mixer.closeMasterInsertSend).not.toHaveBeenCalled(); // route stays live
    expect(lastMasterState(events)).toBe("bypassed");

    receiver.setMasterInsertBypass(false);
    expect(mixer.engageMasterInsert).toHaveBeenCalled();
    expect(lastMasterState(events)).toBe("engaged");
    receiver.destroy();
  });

  it("arms a saved reconnect intent and engages when the exact session redocks", async () => {
    const mixer = makeMixer();
    const events: BridgeEvent[] = [];
    const receiver = new SuiteBridgeReceiver(mixer as never, (event) => events.push(event));
    // Restore intent before the tool is docked (project load).
    receiver.restoreMasterInsert("fx-saved");
    expect(receiver.getMasterInsert()).toBe("fx-saved");
    expect(mixer.setMasterInsertChannel).not.toHaveBeenCalled();

    // The exact session redocks → the connect path arms the master graph.
    const target = { postMessage: vi.fn() } as unknown as Window;
    receiver.connectSuite(configForSource("fxboy")!, target, ORIGIN, "fx-saved");
    expect(mixer.setMasterInsertChannel).toHaveBeenCalledWith("suite:fx-saved");

    // Its first return opens the dedicated master send (not a per-track aux send).
    post(target, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-open",
      sessionId: "fx-saved",
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "fx-return",
      sampleRate: 48_000,
      channels: 2,
    }, [{ close: vi.fn() } as unknown as MessagePort]);
    await vi.waitFor(() => expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled());
    expect(mixer.openAuxPcmSend).not.toHaveBeenCalled();
    receiver.destroy();
  });
});

describe("master insert — hardening regressions (task 966)", () => {
  async function engage() {
    const ctx = await establishFx();
    ctx.receiver.setMasterInsert(ctx.sessionId);
    await vi.waitFor(() =>
      expect(ctx.mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
    );
    post(ctx.target, {
      protocol: MIXBOY_INSERT_PROTOCOL,
      type: "mixboy:insert-ready",
      sessionId: ctx.sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "master-insert-1",
    });
    await vi.waitFor(() =>
      expect(ctx.mixer.engageMasterInsert as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
    );
    return ctx;
  }

  it("fails open to the dry master when the engaged return goes silent (sustained starve)", async () => {
    // Finding 1: an engaged insert holds the dry master at 0, so a return that
    // dies (FxBoy paused/tab-closed/crashed) would play SILENCE. The worklet's
    // sustained-starve signal must fail it open to dry.
    const { receiver, mixer, events } = await engage();
    (mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).mockClear();
    const attachCalls = (mixer.attachPcmStream as ReturnType<typeof vi.fn>).mock.calls;
    const onStarved = attachCalls.find((c) => c[1] === "fx-return")?.[5] as (() => void) | undefined;
    expect(typeof onStarved).toBe("function");
    onStarved!();
    expect(mixer.disengageMasterInsert).toHaveBeenCalled();
    expect(lastMasterState(events)).toBe("failed");
    receiver.destroy();
  });

  it("ignores a sustained starve on a return that is not the master insert", async () => {
    // The same worklet serves ordinary suite sources; their starve must NOT tear
    // anything down (they auto-resume). Here the session is a per-track insert.
    const { receiver, mixer } = await establishFx();
    (mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).mockClear();
    const attachCalls = (mixer.attachPcmStream as ReturnType<typeof vi.fn>).mock.calls;
    const onStarved = attachCalls.find((c) => c[1] === "fx-return")?.[5] as (() => void) | undefined;
    onStarved?.();
    expect(mixer.disengageMasterInsert).not.toHaveBeenCalled();
    receiver.destroy();
  });

  it("fails open if FxBoy never confirms the master insert (handshake watchdog)", async () => {
    // Finding 2: with no insert-ready, the insert used to sit in "engaging" forever
    // with the master-bus capture running. The watchdog fails it open to dry.
    const { receiver, mixer, events, sessionId } = await establishFx();
    receiver.setMasterInsert(sessionId);
    await vi.waitFor(() =>
      expect(mixer.openMasterInsertSend as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
    );
    await vi.waitFor(
      () => expect(mixer.disengageMasterInsert as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
      { timeout: 6000 },
    );
    expect(lastMasterState(events)).toBe("failed");
    receiver.destroy();
  }, 10000);

  it("preserves the parked bypass across a failure, and Off clears it (Retry contract)", async () => {
    // Finding 3: a failure keeps the performer's parked bypass so Retry restores it;
    // routing Retry through Off (as the old handler did) wiped that preference.
    const { receiver, target, events, sessionId } = await engage();
    receiver.setMasterInsertBypass(true);
    expect(receiver.isMasterInsertBypassed()).toBe(true);
    post(target, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "fx-return",
    });
    expect(lastMasterState(events)).toBe("failed");
    expect(receiver.isMasterInsertBypassed()).toBe(true); // preserved for Retry
    receiver.setMasterInsert(null); // what the OLD retry did first
    expect(receiver.isMasterInsertBypassed()).toBe(false); // Off clears it
    receiver.destroy();
  });

  it("restoreMasterInsert clears a stale bypass left by a prior failure (clean load)", async () => {
    // Finding 4: after a failure the session id is already null, so restore's
    // disengage branches don't run; it must still reset bypass so a loaded project
    // never inherits a stale parked-dry state.
    const { receiver, target, sessionId } = await engage();
    receiver.setMasterInsertBypass(true);
    post(target, {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId,
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "fx-return",
    });
    expect(receiver.isMasterInsertBypassed()).toBe(true);
    receiver.restoreMasterInsert("fx-saved");
    expect(receiver.isMasterInsertBypassed()).toBe(false);
    receiver.destroy();
  });
});
