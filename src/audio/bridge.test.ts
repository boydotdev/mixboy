import { describe, expect, it, vi } from "vitest";
import {
  MIXBOY_INSERT_PROTOCOL,
  MIXBOY_CONTROL_PROTOCOL,
  MIXBOY_PROTOCOL,
  canRenegotiatePeer,
  configForSource,
  parseSourceMessage,
  sessionIdForSuiteChannel,
  sourceAllowsOrigin,
  SuiteBridgeReceiver,
} from "./bridge";
import { MIXBOY_PCM_TRANSPORT } from "./pcm";
import { MIXBOY_MIDI_BUSES, MIXBOY_MIDI_TRANSPORT } from "../midi/protocol";

describe("suite bridge protocol", () => {
  it("binds known source ids to exact origins", () => {
    expect(configForSource("chopboy")?.name).toBe("Chop Boy");
    expect(sourceAllowsOrigin("chopboy", "https://chop.boy.dev")).toBe(true);
    expect(sourceAllowsOrigin("chopboy", "https://evil.example")).toBe(false);
    expect(configForSource("kitboy")?.shortName).toBe("KIT");
    expect(sourceAllowsOrigin("kitboy", "https://kit.boy.dev")).toBe(true);
    expect(sourceAllowsOrigin("kitboy", "https://evil.example")).toBe(false);
    expect(configForSource("fxboy")?.name).toBe("FxBoy");
    expect(sourceAllowsOrigin("fxboy", "https://fx.boy.dev")).toBe(true);
    expect(sourceAllowsOrigin("fxboy", "http://localhost:5178")).toBe(true);
    expect(sourceAllowsOrigin("fxboy", "https://evil.example")).toBe(false);
    expect(sourceAllowsOrigin("unknown", "https://chop.boy.dev")).toBe(false);
    expect(sessionIdForSuiteChannel("suite:kit-two")).toBe("kit-two");
    expect(sessionIdForSuiteChannel("device:kit-two")).toBeNull();
  });

  it("accepts a valid offer and rejects malformed or foreign messages", () => {
    expect(
      parseSourceMessage({
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:offer",
        sessionId: "session-1",
        sourceId: "timbral",
        sourceName: "Timbral",
        description: { type: "offer", sdp: "v=0" },
      }),
    ).toMatchObject({ sourceId: "timbral", type: "mixboy:offer" });
    expect(parseSourceMessage({ protocol: "wrong", type: "mixboy:offer" })).toBeNull();
    expect(
      parseSourceMessage({
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:offer",
        sessionId: "session-1",
        sourceId: "unknown",
        description: { type: "offer", sdp: "v=0" },
      }),
    ).toBeNull();
  });

  it("keeps a live peer for multi-track renegotiation", () => {
    expect(canRenegotiatePeer({ connectionState: "connected" })).toBe(true);
    expect(canRenegotiatePeer({ connectionState: "connecting" })).toBe(true);
    expect(canRenegotiatePeer({ connectionState: "disconnected" })).toBe(true);
    expect(canRenegotiatePeer({ connectionState: "failed" })).toBe(false);
    expect(canRenegotiatePeer({ connectionState: "closed" })).toBe(false);
    expect(canRenegotiatePeer(null)).toBe(false);
  });

  it("accepts only strict lossless PCM stream envelopes", () => {
    expect(parseSourceMessage({
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-open",
      sessionId: "session-1",
      sourceId: "chopboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "workbench-1",
      sampleRate: 48_000,
      channels: 2,
    })).toMatchObject({ type: "mixboy:pcm-open", streamId: "workbench-1" });
    expect(parseSourceMessage({
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-open",
      sessionId: "session-1",
      sourceId: "chopboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "workbench-1",
      sampleRate: 48_000,
      channels: 1,
    })).toBeNull();
    expect(parseSourceMessage({
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-close",
      sessionId: "session-1",
      sourceId: "chopboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "workbench-1",
    })).toMatchObject({ type: "mixboy:pcm-close" });
  });

  it("accepts only strict FxBoy insert control envelopes", () => {
    const ready = {
      protocol: MIXBOY_INSERT_PROTOCOL,
      type: "mixboy:insert-ready",
      sessionId: "fx-one",
      sourceId: "fxboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "mixboy-insert-1",
    };
    expect(parseSourceMessage(ready)).toMatchObject({ type: "mixboy:insert-ready" });
    expect(parseSourceMessage({ ...ready, sourceId: "chopboy" })).toBeNull();
    expect(parseSourceMessage({ ...ready, streamId: "../unsafe" })).toBeNull();
    expect(parseSourceMessage({ ...ready, type: "mixboy:insert-close", reason: "x".repeat(513) })).toBeNull();
  });

  it("keeps an FxBoy PCM return provisional until its insert input is ready", async () => {
    const remotePort = { close: vi.fn() } as unknown as MessagePort;
    const mixer = {
      addSuiteChannel: vi.fn(),
      createAuxSend: vi.fn(),
      setChannelStatus: vi.fn(),
      attachPcmStream: vi.fn().mockResolvedValue(undefined),
      detachPcmStream: vi.fn(),
      openAuxPcmSend: vi.fn().mockResolvedValue({
        remotePort,
        description: {
          transport: MIXBOY_PCM_TRANSPORT,
          streamId: "mixboy-insert-1",
          sampleRate: 48_000,
          channels: 2,
        },
      }),
      closeAuxSend: vi.fn(),
      removeAuxSend: vi.fn(),
      getAuxSendSources: vi.fn(() => ["tone:one", "file:two"]),
      removeChannel: vi.fn(),
    };
    const listener = vi.fn();
    const receiver = new SuiteBridgeReceiver(mixer as never, listener);
    const postMessage = vi.fn();
    const target = { postMessage } as unknown as Window;
    receiver.connectSuite(configForSource("fxboy")!, target, "https://fx.boy.dev", "fx-one");
    expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mixboy:connect",
        insert: {
          protocol: MIXBOY_INSERT_PROTOCOL,
          transport: MIXBOY_PCM_TRANSPORT,
          channels: 2,
        },
      }),
      "https://fx.boy.dev",
    );

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-open",
        sessionId: "fx-one",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "fx-return",
        sampleRate: 48_000,
        channels: 2,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [{ close: vi.fn() } as unknown as MessagePort],
    }));
    await vi.waitFor(() => expect(mixer.openAuxPcmSend).toHaveBeenCalledOnce());
    expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-open",
        streamId: "mixboy-insert-1",
      }),
      "https://fx.boy.dev",
      [remotePort],
    );
    expect(target.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready" }),
      "https://fx.boy.dev",
    );

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-ready",
        sessionId: "fx-one",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "mixboy-insert-1",
      },
      origin: "https://fx.boy.dev",
      source: target,
    }));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "fx-return" }),
      "https://fx.boy.dev",
    ));
    expect(mixer.setChannelStatus).toHaveBeenCalledWith(
      "suite:fx-one",
      "live",
      "2 inputs · Lossless insert return",
    );
    const insertEvents = mixer.openAuxPcmSend.mock.calls[0]?.[1] as {
      onMismatch: (rates: { sourceRate: number; sinkRate: number }) => void;
    };
    insertEvents.onMismatch({ sourceRate: 48_000, sinkRate: 44_100 });
    expect(mixer.setChannelStatus).toHaveBeenLastCalledWith(
      "suite:fx-one",
      "error",
      expect.stringMatching(/matching sample rates.*insert disconnected/i),
    );
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      type: "error",
      message: expect.stringMatching(/insert disconnected/i),
    }));
    receiver.destroy();
  });

  it("tears down the paired insert when transferring its input port throws", async () => {
    const remotePort = { close: vi.fn() } as unknown as MessagePort;
    const mixer = {
      addSuiteChannel: vi.fn(),
      createAuxSend: vi.fn(),
      setChannelStatus: vi.fn(),
      attachPcmStream: vi.fn().mockResolvedValue(undefined),
      detachPcmStream: vi.fn(),
      openAuxPcmSend: vi.fn().mockResolvedValue({
        remotePort,
        description: {
          transport: MIXBOY_PCM_TRANSPORT,
          streamId: "throwing-insert",
          sampleRate: 48_000,
          channels: 2,
        },
      }),
      closeAuxSend: vi.fn(),
      removeAuxSend: vi.fn(),
      getAuxSendSources: vi.fn(() => []),
      removeChannel: vi.fn(),
    };
    const listener = vi.fn();
    const target = {
      postMessage: vi.fn((message: { type?: string }) => {
        if (message.type === "mixboy:insert-open") throw new DOMException("transfer failed", "DataCloneError");
      }),
    } as unknown as Window;
    const receiver = new SuiteBridgeReceiver(mixer as never, listener);
    receiver.connectSuite(configForSource("fxboy")!, target, "https://fx.boy.dev", "fx-throw");

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-open",
        sessionId: "fx-throw",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "return-throw",
        sampleRate: 48_000,
        channels: 2,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [{ close: vi.fn() } as unknown as MessagePort],
    }));

    await vi.waitFor(() => expect(mixer.closeAuxSend).toHaveBeenCalledWith("fx-throw"));
    expect(remotePort.close).toHaveBeenCalled();
    expect(mixer.detachPcmStream).toHaveBeenCalledWith("suite:fx-throw", "return-throw");
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    receiver.destroy();
  });

  it("keeps a trusted FxBoy dock session alive across route disconnect and accepts a fresh insert", async () => {
    const makeHandle = (streamId: string) => ({
      remotePort: { close: vi.fn() } as unknown as MessagePort,
      description: {
        transport: MIXBOY_PCM_TRANSPORT,
        streamId,
        sampleRate: 48_000,
        channels: 2,
      },
    });
    const mixer = {
      addSuiteChannel: vi.fn(),
      createAuxSend: vi.fn(),
      setChannelStatus: vi.fn(),
      attachPcmStream: vi.fn().mockResolvedValue(undefined),
      detachPcmStream: vi.fn(),
      openAuxPcmSend: vi.fn()
        .mockResolvedValueOnce(makeHandle("insert-before"))
        .mockResolvedValueOnce(makeHandle("insert-after")),
      closeAuxSend: vi.fn(),
      removeAuxSend: vi.fn(),
      getAuxSendSources: vi.fn(() => ["tone:one"]),
      setAuxSendSources: vi.fn((_: string, ids: string[]) => ids),
      removeChannel: vi.fn(),
    };
    const postMessage = vi.fn();
    const target = { postMessage } as unknown as Window;
    const receiver = new SuiteBridgeReceiver(mixer as never, vi.fn());
    receiver.connectSuite(configForSource("fxboy")!, target, "https://fx.boy.dev", "fx-persistent");

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:disconnect",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        reason: "Local output selected",
      },
      origin: "https://fx.boy.dev",
      source: target,
    }));

    expect(mixer.removeChannel).not.toHaveBeenCalled();
    expect(mixer.removeAuxSend).toHaveBeenCalledWith("fx-persistent");
    expect(mixer.createAuxSend).toHaveBeenCalledTimes(2);
    expect(mixer.setAuxSendSources).toHaveBeenCalledWith("fx-persistent", ["tone:one"]);
    expect(postMessage.mock.calls.filter(([message]) => message.type === "mixboy:connect")).toHaveLength(2);

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-open",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "return-after",
        sampleRate: 48_000,
        channels: 2,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [{ close: vi.fn() } as unknown as MessagePort],
    }));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:insert-open", streamId: "insert-before" }),
      "https://fx.boy.dev",
      expect.any(Array),
    ));
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-ready",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "insert-before",
      },
      origin: "https://fx.boy.dev",
      source: target,
    }));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "return-after" }),
      "https://fx.boy.dev",
    ));

    const staleCallbacks = mixer.openAuxPcmSend.mock.calls[0]?.[1] as { onFailure: (reason: string) => void };
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-close",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "return-after",
      },
      origin: "https://fx.boy.dev",
      source: target,
    }));
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-open",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "return-latest",
        sampleRate: 48_000,
        channels: 2,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [{ close: vi.fn() } as unknown as MessagePort],
    }));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:insert-open", streamId: "insert-after" }),
      "https://fx.boy.dev",
      expect.any(Array),
    ));
    const closesBeforeStaleFailure = mixer.closeAuxSend.mock.calls.length;
    staleCallbacks.onFailure("old sender failed late");
    expect(mixer.closeAuxSend).toHaveBeenCalledTimes(closesBeforeStaleFailure);

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_INSERT_PROTOCOL,
        type: "mixboy:insert-ready",
        sessionId: "fx-persistent",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "insert-after",
      },
      origin: "https://fx.boy.dev",
      source: target,
    }));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "return-latest" }),
      "https://fx.boy.dev",
    ));
    receiver.destroy();
  });

  it("accepts only strict internal MIDI port envelopes", () => {
    expect(parseSourceMessage({
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:midi-open",
      sessionId: "session-1",
      sourceId: "chordboy",
      transport: MIXBOY_MIDI_TRANSPORT,
      directions: ["send"],
    })).toMatchObject({ type: "mixboy:midi-open", directions: ["send"] });
    expect(parseSourceMessage({
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:midi-open",
      sessionId: "session-1",
      sourceId: "chordboy",
      transport: MIXBOY_MIDI_TRANSPORT,
      directions: ["send", "send"],
    })).toBeNull();
  });

  it("advertises MIDI buses and accepts one port only from the bound source", () => {
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const listener = vi.fn();
    const receiver = new SuiteBridgeReceiver(mixer as never, listener);
    const target = { postMessage: vi.fn() } as unknown as Window;
    receiver.connectSuite(
      configForSource("chordboy")!,
      target,
      "https://chord.boy.dev",
      "session-midi",
    );
    expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mixboy:connect",
        midi: expect.objectContaining({
          transport: MIXBOY_MIDI_TRANSPORT,
          buses: [...MIXBOY_MIDI_BUSES],
          clock: expect.objectContaining({ playing: false, bpm: 120 }),
        }),
      }),
      "https://chord.boy.dev",
    );

    const message = {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:midi-open",
      sessionId: "session-midi",
      sourceId: "chordboy",
      transport: MIXBOY_MIDI_TRANSPORT,
      directions: ["send"],
    };
    const foreignPort = {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
    } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: message,
      origin: "https://evil.example",
      source: target,
      ports: [foreignPort],
    }));
    expect(foreignPort.close).toHaveBeenCalledOnce();
    expect(foreignPort.postMessage).not.toHaveBeenCalled();

    const port = {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
      onmessage: null,
      onmessageerror: null,
    } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: message,
      origin: "https://chord.boy.dev",
      source: target,
      ports: [port],
    }));
    expect(port.start).toHaveBeenCalledOnce();
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "mixboy:midi-ready",
      transport: MIXBOY_MIDI_TRANSPORT,
      buses: [...MIXBOY_MIDI_BUSES],
      clock: expect.objectContaining({ playing: false, bpm: 120 }),
    }));
    receiver.destroy();
    expect(port.close).toHaveBeenCalledOnce();
  });

  it("keeps multiple copies of one suite tool in independent sessions and strips", () => {
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const receiver = new SuiteBridgeReceiver(mixer as never, vi.fn());
    const firstTarget = { postMessage: vi.fn() } as unknown as Window;
    const secondTarget = { postMessage: vi.fn() } as unknown as Window;
    const kit = configForSource("kitboy")!;

    receiver.connectSuite(kit, firstTarget, "https://kit.boy.dev", "kit-one", "Kit");
    receiver.connectSuite(kit, secondTarget, "https://kit.boy.dev", "kit-two", "Kit 2");

    expect(mixer.addSuiteChannel).toHaveBeenNthCalledWith(
      1,
      "suite:kit-one",
      "Kit",
      "Waiting for routed audio…",
    );
    expect(mixer.addSuiteChannel).toHaveBeenNthCalledWith(
      2,
      "suite:kit-two",
      "Kit 2",
      "Waiting for routed audio…",
    );
    expect(firstTarget.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:disconnect" }),
      "https://kit.boy.dev",
    );

    expect(receiver.sendControlInput("kit-one", {
      event: "keydown",
      key: "q",
      code: "KeyQ",
    })).toBe(true);
    expect(firstTarget.postMessage).toHaveBeenCalledWith({
      protocol: MIXBOY_CONTROL_PROTOCOL,
      type: "mixboy:control-input",
      sessionId: "kit-one",
      sourceId: "kitboy",
      event: "keydown",
      key: "q",
      code: "KeyQ",
    }, "https://kit.boy.dev");
    expect(receiver.sendControlInput("missing", { event: "release" })).toBe(false);

    receiver.disconnectSession("kit-one");
    expect(mixer.removeChannel).toHaveBeenCalledWith("suite:kit-one");
    expect(mixer.removeChannel).not.toHaveBeenCalledWith("suite:kit-two");
    expect(secondTarget.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:disconnect" }),
      "https://kit.boy.dev",
    );
    receiver.destroy();
  });

  it("advertises PCM and accepts its port only from the bound window and origin", async () => {
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      attachPcmStream: vi.fn().mockResolvedValue(undefined),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const listener = vi.fn();
    const receiver = new SuiteBridgeReceiver(mixer as never, listener);
    const target = { postMessage: vi.fn() } as unknown as Window;
    const config = configForSource("chopboy")!;
    receiver.connectSuite(config, target, "https://chop.boy.dev", "session-pcm");
    expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mixboy:connect",
        transports: [MIXBOY_PCM_TRANSPORT],
      }),
      "https://chop.boy.dev",
    );

    const message = {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-open",
      sessionId: "session-pcm",
      sourceId: "chopboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "main",
      sampleRate: 48_000,
      channels: 2,
    };
    const foreignPort = { close: vi.fn() } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: message,
      origin: "https://evil.example",
      source: target,
      ports: [foreignPort],
    }));
    expect(mixer.attachPcmStream).not.toHaveBeenCalled();

    const port = { close: vi.fn() } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: message,
      origin: "https://chop.boy.dev",
      source: target,
      ports: [port],
    }));
    await vi.waitFor(() => expect(mixer.attachPcmStream).toHaveBeenCalledWith(
      "suite:session-pcm",
      "main",
      port,
      48_000,
      expect.any(Function),
      expect.any(Function),
    ));
    await vi.waitFor(() => expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "main" }),
      "https://chop.boy.dev",
    ));
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "connected" }));

    const reportFailure = mixer.attachPcmStream.mock.calls[0]?.[4] as
      | ((reason: string) => void)
      | undefined;
    reportFailure?.("Playback processor crashed.");
    expect(mixer.detachPcmStream).toHaveBeenCalledWith("suite:session-pcm", "main");
    expect(target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mixboy:pcm-close",
        streamId: "main",
        reason: "Playback processor crashed.",
      }),
      "https://chop.boy.dev",
    );
    expect(mixer.setChannelStatus).toHaveBeenCalledWith(
      "suite:session-pcm",
      "error",
      "Playback processor crashed. Reconnect from the source tool.",
    );
    receiver.destroy();
  });

  it("closes transferred ports on malformed and valid non-port control messages", () => {
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const receiver = new SuiteBridgeReceiver(mixer as never, vi.fn());
    const target = { postMessage: vi.fn() } as unknown as Window;
    receiver.connectSuite(
      configForSource("fxboy")!,
      target,
      "https://fx.boy.dev",
      "session-ports",
    );

    const malformedPort = { close: vi.fn() } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: { protocol: "wrong" },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [malformedPort],
    }));
    expect(malformedPort.close).toHaveBeenCalledOnce();

    const validStray = { close: vi.fn() } as unknown as MessagePort;
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:ice",
        sessionId: "session-ports",
        sourceId: "fxboy",
        candidate: null,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports: [validStray],
    }));
    expect(validStray.close).toHaveBeenCalledOnce();
    receiver.destroy();
  });

  it("closes every transferred port when PCM does not provide exactly one", () => {
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const receiver = new SuiteBridgeReceiver(mixer as never, vi.fn());
    const target = { postMessage: vi.fn() } as unknown as Window;
    receiver.connectSuite(configForSource("fxboy")!, target, "https://fx.boy.dev", "bad-pcm-ports");
    const ports = [
      {
        close: vi.fn(() => {
          throw new Error("already closed");
        }),
      } as unknown as MessagePort,
      { close: vi.fn() } as unknown as MessagePort,
    ];
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-open",
        sessionId: "bad-pcm-ports",
        sourceId: "fxboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "main",
        sampleRate: 48_000,
        channels: 2,
      },
      origin: "https://fx.boy.dev",
      source: target,
      ports,
    }));
    expect(ports.every((port) => vi.mocked(port.close).mock.calls.length === 1)).toBe(true);
    receiver.destroy();
  });

  it("cancels a pending PCM attach before it can become live", async () => {
    let finishAttach: (() => void) | undefined;
    const mixer = {
      addSuiteChannel: vi.fn(),
      setChannelStatus: vi.fn(),
      attachPcmStream: vi.fn(() => new Promise<void>((resolve) => {
        finishAttach = resolve;
      })),
      detachPcmStream: vi.fn(),
      removeChannel: vi.fn(),
    };
    const receiver = new SuiteBridgeReceiver(mixer as never, vi.fn());
    const target = { postMessage: vi.fn() } as unknown as Window;
    receiver.connectSuite(
      configForSource("chopboy")!,
      target,
      "https://chop.boy.dev",
      "pending-session",
    );
    const open = {
      protocol: MIXBOY_PROTOCOL,
      type: "mixboy:pcm-open",
      sessionId: "pending-session",
      sourceId: "chopboy",
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "pending-main",
      sampleRate: 48_000,
      channels: 2,
    };
    window.dispatchEvent(new MessageEvent("message", {
      data: open,
      origin: "https://chop.boy.dev",
      source: target,
      ports: [{ close: vi.fn() } as unknown as MessagePort],
    }));
    await vi.waitFor(() => expect(mixer.attachPcmStream).toHaveBeenCalledOnce());
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        protocol: MIXBOY_PROTOCOL,
        type: "mixboy:pcm-close",
        sessionId: "pending-session",
        sourceId: "chopboy",
        transport: MIXBOY_PCM_TRANSPORT,
        streamId: "pending-main",
      },
      origin: "https://chop.boy.dev",
      source: target,
    }));
    finishAttach?.();
    await vi.waitFor(() => expect(mixer.detachPcmStream).toHaveBeenCalledWith(
      "suite:pending-session",
      "pending-main",
    ));
    expect(target.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "mixboy:pcm-ready", streamId: "pending-main" }),
      "https://chop.boy.dev",
    );
    receiver.destroy();
  });
});
