import { describe, expect, it } from "vitest";
import {
  MIXBOY_PCM_TRANSPORT,
  isPcmStreamDescription,
  validPcmStreamId,
} from "./pcm";

describe("lossless PCM transport metadata", () => {
  it("accepts an exact stereo stream contract", () => {
    expect(isPcmStreamDescription({
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "chop-main_1",
      sampleRate: 48_000,
      channels: 2,
    })).toBe(true);
  });

  it("rejects unsafe ids and unsupported channel or sample-rate metadata", () => {
    expect(validPcmStreamId("../../other-session")).toBe(false);
    expect(isPcmStreamDescription({
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "stream-1",
      sampleRate: 48_000,
      channels: 1,
    })).toBe(false);
    expect(isPcmStreamDescription({
      transport: MIXBOY_PCM_TRANSPORT,
      streamId: "stream-1",
      sampleRate: 384_000,
      channels: 2,
    })).toBe(false);
  });
});
