import { describe, expect, it } from "vitest";
import {
  MAX_WAV_DATA_BYTES,
  WAV_HEADER_BYTES,
  Wav24Encoder,
  buildWavHeader,
  clampSample,
  encodeWav,
  floatToInt24,
  int24ToFloat,
  interleaveTo24LE,
  projectedWavBytes,
  readInt24LE,
} from "./wav";

/** Read four ASCII bytes. */
function ascii(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

interface ParsedWav {
  format: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitDepth: number;
  dataBytes: number;
  riffSize: number;
  frames: Float32Array[]; // decoded planar channels
}

/** Minimal WAV parser for byte-exact structural assertions. */
function parseWav(buffer: ArrayBuffer): ParsedWav {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  expect(ascii(view, 0)).toBe("RIFF");
  expect(ascii(view, 8)).toBe("WAVE");
  expect(ascii(view, 12)).toBe("fmt ");
  expect(view.getUint32(16, true)).toBe(16);
  const format = view.getUint16(20, true);
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const byteRate = view.getUint32(28, true);
  const blockAlign = view.getUint16(32, true);
  const bitDepth = view.getUint16(34, true);
  expect(ascii(view, 36)).toBe("data");
  const dataBytes = view.getUint32(40, true);
  const bytesPerSample = bitDepth / 8;
  const frameCount = dataBytes / (channels * bytesPerSample);
  const planar: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(frameCount));
  let offset = WAV_HEADER_BYTES;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      planar[channel]![frame] = int24ToFloat(readInt24LE(bytes, offset));
      offset += bytesPerSample;
    }
  }
  return {
    format,
    channels,
    sampleRate,
    byteRate,
    blockAlign,
    bitDepth,
    dataBytes,
    riffSize: view.getUint32(4, true),
    frames: planar,
  };
}

describe("24-bit sample conversion", () => {
  it("clamps out-of-range floats", () => {
    expect(clampSample(2)).toBe(1);
    expect(clampSample(-2)).toBe(-1);
    expect(clampSample(0.25)).toBe(0.25);
    expect(clampSample(Number.NaN)).toBe(0);
  });

  it("maps full-scale floats to the signed 24-bit extremes and back", () => {
    expect(floatToInt24(1)).toBe(8_388_607);
    expect(floatToInt24(-1)).toBe(-8_388_608);
    expect(floatToInt24(0)).toBe(0);
    expect(floatToInt24(2)).toBe(8_388_607); // clipped
    expect(floatToInt24(-2)).toBe(-8_388_608); // clipped
    expect(int24ToFloat(floatToInt24(0.5))).toBeCloseTo(0.5, 5);
    expect(int24ToFloat(floatToInt24(-0.5))).toBeCloseTo(-0.5, 5);
  });

  it("round-trips signed 24-bit LE bytes including negatives", () => {
    const bytes = new Uint8Array(6);
    // interleaveTo24LE writes; readInt24LE reads.
    const chunk = interleaveTo24LE([new Float32Array([-1]), new Float32Array([1])], 1);
    bytes.set(chunk);
    expect(readInt24LE(bytes, 0)).toBe(-8_388_608);
    expect(readInt24LE(bytes, 3)).toBe(8_388_607);
  });
});

describe("WAV header", () => {
  it("writes correct little-endian fmt fields for stereo 24-bit at 48 kHz", () => {
    const header = buildWavHeader(6000, 48_000, 2);
    const view = new DataView(header.buffer);
    expect(ascii(view, 0)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + 6000);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(2); // channels
    expect(view.getUint32(24, true)).toBe(48_000);
    expect(view.getUint16(32, true)).toBe(6); // block align = 2ch * 3 bytes
    expect(view.getUint32(28, true)).toBe(48_000 * 6); // byte rate
    expect(view.getUint16(34, true)).toBe(24); // bit depth
    expect(view.getUint32(40, true)).toBe(6000);
  });

  it("word-aligns the RIFF size for an odd data payload", () => {
    const header = buildWavHeader(9, 44_100, 1);
    const view = new DataView(header.buffer);
    expect(view.getUint32(40, true)).toBe(9); // data chunk reports true size
    expect(view.getUint32(4, true)).toBe(36 + 10); // RIFF accounts for the pad byte
  });

  it("rejects a data length beyond the 4 GiB RIFF limit", () => {
    expect(() => buildWavHeader(MAX_WAV_DATA_BYTES + 1, 48_000, 2)).toThrow(/RIFF limit/);
  });
});

describe("encodeWav", () => {
  it("encodes stereo interleaved samples at 44.1 kHz with exact bytes", () => {
    const left = new Float32Array([0, 0.5, -0.5, 1]);
    const right = new Float32Array([0.25, -0.25, 1, -1]);
    const parsed = parseWav(encodeWav([left, right], 44_100));
    expect(parsed.format).toBe(1);
    expect(parsed.channels).toBe(2);
    expect(parsed.sampleRate).toBe(44_100);
    expect(parsed.bitDepth).toBe(24);
    expect(parsed.dataBytes).toBe(4 * 2 * 3);
    for (let i = 0; i < left.length; i += 1) {
      expect(parsed.frames[0]![i]).toBeCloseTo(left[i]!, 4);
      expect(parsed.frames[1]![i]).toBeCloseTo(right[i]!, 4);
    }
  });

  it("encodes silence as exact zero samples", () => {
    const parsed = parseWav(encodeWav([new Float32Array(8), new Float32Array(8)], 48_000));
    expect(parsed.dataBytes).toBe(8 * 2 * 3);
    expect([...parsed.frames[0]!]).toEqual(new Array(8).fill(0));
    expect([...parsed.frames[1]!]).toEqual(new Array(8).fill(0));
  });

  it("clips over-unity samples to full scale, not wraparound", () => {
    const parsed = parseWav(encodeWav([new Float32Array([4, -4]), new Float32Array([-9, 9])], 48_000));
    expect(parsed.frames[0]![0]).toBeCloseTo(1, 5);
    expect(parsed.frames[0]![1]).toBeCloseTo(-1, 5);
    expect(parsed.frames[1]![0]).toBeCloseTo(-1, 5);
    expect(parsed.frames[1]![1]).toBeCloseTo(1, 5);
  });

  it("pads a short channel with silence during interleave", () => {
    // Right channel shorter than the requested frame count → trailing silence.
    const parsed = parseWav(encodeWav([new Float32Array([0.5, 0.5, 0.5]), new Float32Array([0.5])], 48_000));
    expect(parsed.frames[1]![0]).toBeCloseTo(0.5, 4);
    expect(parsed.frames[1]![1]).toBe(0);
    expect(parsed.frames[1]![2]).toBe(0);
  });
});

describe("Wav24Encoder incremental encoding", () => {
  it("accumulates blocks into one valid file with equal per-channel counts", () => {
    const encoder = new Wav24Encoder(48_000, 2);
    encoder.push([new Float32Array([0.1, 0.2]), new Float32Array([-0.1, -0.2])], 2);
    encoder.push([new Float32Array([0.3]), new Float32Array([-0.3])], 1);
    expect(encoder.frameCount).toBe(3);
    expect(encoder.dataBytes).toBe(3 * 2 * 3);
    const parsed = parseWav(encoder.finish());
    expect(parsed.frames[0]!.length).toBe(3);
    expect(parsed.frames[1]!.length).toBe(3);
    expect(parsed.frames[0]![2]).toBeCloseTo(0.3, 4);
    expect(parsed.frames[1]![2]).toBeCloseTo(-0.3, 4);
  });

  it("trips the size guard before overflowing the RIFF header", () => {
    const encoder = new Wav24Encoder(48_000, 2, 12); // room for exactly two stereo frames
    encoder.push([new Float32Array([0]), new Float32Array([0])], 1);
    encoder.push([new Float32Array([0]), new Float32Array([0])], 1);
    expect(() => encoder.push([new Float32Array([0]), new Float32Array([0])], 1)).toThrow(/size limit/);
  });
});

describe("projectedWavBytes", () => {
  it("accounts for header plus interleaved payload", () => {
    expect(projectedWavBytes(0, 2)).toBe(WAV_HEADER_BYTES);
    expect(projectedWavBytes(48_000, 2)).toBe(WAV_HEADER_BYTES + 48_000 * 2 * 3);
    // One minute stereo 24-bit @48k ≈ 16.5 MB of data.
    expect(projectedWavBytes(48_000 * 60, 2)).toBe(WAV_HEADER_BYTES + 48_000 * 60 * 6);
  });
});
