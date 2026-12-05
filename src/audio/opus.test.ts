import { describe, expect, it } from "vitest";
import { preferStudioOpus } from "./opus";

const BASE_SDP = [
  "v=0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 109 0",
  "a=rtpmap:109 opus/48000/2",
  "a=fmtp:109 minptime=20;useinbandfec=1;foo=bar",
  "a=ptime:20",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=rtpmap:96 VP8/90000",
].join("\r\n") + "\r\n";

describe("studio Opus fallback", () => {
  it("upgrades the dynamic Opus payload to stereo maximum-quality 10 ms audio", () => {
    const result = preferStudioOpus({ type: "answer", sdp: BASE_SDP }).sdp ?? "";
    expect(result).toContain(
      "a=fmtp:109 minptime=10;useinbandfec=0;foo=bar;stereo=1;sprop-stereo=1;" +
      "maxaveragebitrate=510000;maxplaybackrate=48000;usedtx=0;cbr=1",
    );
    expect(result).toContain("a=ptime:10\r\na=maxptime:10\r\nm=video");
    expect(result.endsWith("\r\n")).toBe(true);
  });

  it("adds fmtp and packet timing when Opus has no existing parameters", () => {
    const sdp = "v=0\nm=audio 9 RTP/AVP 120\na=rtpmap:120 OPUS/48000/2\n";
    const result = preferStudioOpus({ type: "answer", sdp }).sdp ?? "";
    expect(result).toContain("a=fmtp:120 stereo=1");
    expect(result).toContain("a=ptime:10");
    expect(result).toContain("a=maxptime:10");
  });

  it("is idempotent and leaves descriptions without stereo Opus untouched", () => {
    const once = preferStudioOpus({ type: "answer", sdp: BASE_SDP });
    expect(preferStudioOpus(once)).toEqual(once);
    const pcmu = { type: "answer" as const, sdp: "v=0\nm=audio 9 RTP/AVP 0\na=rtpmap:0 PCMU/8000\n" };
    expect(preferStudioOpus(pcmu)).toBe(pcmu);
  });
});
