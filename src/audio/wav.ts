/**
 * Pure, dependency-free 24-bit integer PCM WAV encoding for MixBoy's PRINT path.
 *
 * MixBoy prints stereo 24-bit little-endian PCM WAV at the live AudioContext
 * sample rate. There is no lossy fallback. Everything here is deterministic and
 * runs equally well on the main thread, in a Web Worker, or under vitest — it
 * only touches typed arrays, never the audio graph or the DOM. The recorder
 * feeds planar Float32 render blocks in; {@link Wav24Encoder} converts each block
 * to interleaved 24-bit PCM immediately (3 bytes/sample instead of 4, so peak
 * memory is smaller than holding the floats) and prepends a RIFF/fmt header on
 * finish.
 */

export const WAV_BIT_DEPTH = 24;
export const WAV_BYTES_PER_SAMPLE = WAV_BIT_DEPTH / 8; // 3
export const WAV_PCM_FORMAT = 1; // WAVE_FORMAT_PCM
export const WAV_HEADER_BYTES = 44;

/**
 * The RIFF and data chunk sizes are unsigned 32-bit fields, so the whole file
 * must stay below 4 GiB. `ChunkSize` = 36 + dataBytes must fit in a uint32, so
 * the data chunk itself is capped a little under 2^32. This is the hard
 * structural guard; the PRINT panel enforces a friendlier total-memory limit
 * well before this.
 */
export const MAX_WAV_DATA_BYTES = 0xffffffff - 36;

/** Positive and negative full-scale for signed 24-bit PCM. */
const INT24_MAX = 8_388_607;
const INT24_MIN = -8_388_608;
const INT24_RANGE = 0x1000000; // 2^24

/** Clamp a float sample to the normalized [-1, 1] range. */
export function clampSample(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  if (sample > 1) return 1;
  if (sample < -1) return -1;
  return sample;
}

/**
 * Convert a normalized float sample to a signed 24-bit integer, clamping out of
 * range values and rounding to nearest. Negative samples scale against the
 * larger magnitude of the two's-complement range so −1.0 reaches true full
 * scale (−8388608) and +1.0 reaches +8388607.
 */
export function floatToInt24(sample: number): number {
  const clamped = clampSample(sample);
  const scaled = clamped < 0 ? clamped * -INT24_MIN : clamped * INT24_MAX;
  const value = Math.round(scaled);
  if (value > INT24_MAX) return INT24_MAX;
  if (value < INT24_MIN) return INT24_MIN;
  return value;
}

/** Write one signed 24-bit sample as three little-endian two's-complement bytes. */
export function writeInt24LE(bytes: Uint8Array, offset: number, value: number): void {
  const unsigned = value < 0 ? value + INT24_RANGE : value;
  bytes[offset] = unsigned & 0xff;
  bytes[offset + 1] = (unsigned >> 8) & 0xff;
  bytes[offset + 2] = (unsigned >> 16) & 0xff;
}

/** Read three little-endian bytes back into a signed 24-bit integer. */
export function readInt24LE(bytes: Uint8Array, offset: number): number {
  const unsigned = bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
  return unsigned >= 0x800000 ? unsigned - INT24_RANGE : unsigned;
}

/** Decode a signed 24-bit integer back to a normalized float (test/inspection helper). */
export function int24ToFloat(value: number): number {
  return value < 0 ? value / -INT24_MIN : value / INT24_MAX;
}

/** Number of bytes a finished WAV occupies for the given shape. */
export function projectedWavBytes(
  frames: number,
  channels: number,
  bitDepth: number = WAV_BIT_DEPTH,
): number {
  const dataBytes = frames * channels * (bitDepth / 8);
  return WAV_HEADER_BYTES + dataBytes;
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeUint16LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

/**
 * Build the 44-byte canonical RIFF/WAVE/fmt/data header for a PCM stream of the
 * given data length. `dataBytes` is the exact size of the sample payload (before
 * any pad byte); the RIFF `ChunkSize` accounts for the pad byte on odd payloads.
 */
export function buildWavHeader(
  dataBytes: number,
  sampleRate: number,
  channels: number,
  bitDepth: number = WAV_BIT_DEPTH,
): Uint8Array {
  if (!Number.isInteger(dataBytes) || dataBytes < 0) {
    throw new RangeError(`Invalid WAV data length ${dataBytes}.`);
  }
  if (dataBytes > MAX_WAV_DATA_BYTES) {
    throw new RangeError(
      `WAV data (${dataBytes} bytes) exceeds the 4 GiB RIFF limit (${MAX_WAV_DATA_BYTES}).`,
    );
  }
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const padded = dataBytes + (dataBytes % 2); // RIFF chunks are word-aligned
  const header = new Uint8Array(WAV_HEADER_BYTES);
  writeAscii(header, 0, "RIFF");
  writeUint32LE(header, 4, 36 + padded);
  writeAscii(header, 8, "WAVE");
  writeAscii(header, 12, "fmt ");
  writeUint32LE(header, 16, 16); // PCM fmt chunk size
  writeUint16LE(header, 20, WAV_PCM_FORMAT);
  writeUint16LE(header, 22, channels);
  writeUint32LE(header, 24, sampleRate);
  writeUint32LE(header, 28, byteRate);
  writeUint16LE(header, 32, blockAlign);
  writeUint16LE(header, 34, bitDepth);
  writeAscii(header, 36, "data");
  writeUint32LE(header, 40, dataBytes);
  return header;
}

/**
 * Interleave planar Float32 channels into a fresh interleaved 24-bit PCM buffer.
 * Missing or short channels are treated as silence, so a bus whose source was
 * removed mid-take still contributes correctly sized silent frames.
 */
export function interleaveTo24LE(planar: ReadonlyArray<Float32Array>, frames: number): Uint8Array {
  const channels = planar.length;
  const bytes = new Uint8Array(frames * channels * WAV_BYTES_PER_SAMPLE);
  let offset = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const source = planar[channel];
      const sample = source && frame < source.length ? source[frame]! : 0;
      writeInt24LE(bytes, offset, floatToInt24(sample));
      offset += WAV_BYTES_PER_SAMPLE;
    }
  }
  return bytes;
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>, header: Uint8Array, dataBytes: number): ArrayBuffer {
  const padded = dataBytes + (dataBytes % 2);
  const out = new Uint8Array(header.length + padded);
  out.set(header, 0);
  let offset = header.length;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  // Any trailing pad byte stays zero.
  return out.buffer;
}

/**
 * Incremental 24-bit WAV encoder. Feed planar Float32 render blocks with
 * {@link push}; each is converted to interleaved 24-bit PCM straight away and
 * retained as a compact byte chunk. {@link finish} prepends the header and
 * returns the whole file. The running data size is guarded against the 4 GiB
 * RIFF limit on every push so an overrun fails loudly rather than corrupting the
 * header.
 */
export class Wav24Encoder {
  readonly sampleRate: number;
  readonly channels: number;
  readonly maxDataBytes: number;
  private readonly chunks: Uint8Array[] = [];
  private data = 0;
  private frames = 0;

  constructor(sampleRate: number, channels = 2, maxDataBytes = MAX_WAV_DATA_BYTES) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new RangeError(`Invalid sample rate ${sampleRate}.`);
    }
    this.sampleRate = Math.round(sampleRate);
    this.channels = channels;
    this.maxDataBytes = Math.min(maxDataBytes, MAX_WAV_DATA_BYTES);
  }

  /** Total sample-payload bytes accumulated so far (excludes the header). */
  get dataBytes(): number {
    return this.data;
  }

  /** Total frames (per-channel samples) accumulated so far. */
  get frameCount(): number {
    return this.frames;
  }

  push(planar: ReadonlyArray<Float32Array>, frames: number): void {
    if (frames <= 0) return;
    const chunk = interleaveTo24LE(planar, frames);
    if (this.data + chunk.length > this.maxDataBytes) {
      throw new RangeError(
        `Adding ${chunk.length} bytes would exceed the WAV size limit (${this.maxDataBytes}).`,
      );
    }
    this.chunks.push(chunk);
    this.data += chunk.length;
    this.frames += frames;
  }

  /** Append an already-interleaved 24-bit chunk (recorder fast path). */
  pushInterleaved(chunk: Uint8Array, frames: number): void {
    if (!chunk.length) return;
    if (this.data + chunk.length > this.maxDataBytes) {
      throw new RangeError(
        `Adding ${chunk.length} bytes would exceed the WAV size limit (${this.maxDataBytes}).`,
      );
    }
    this.chunks.push(chunk);
    this.data += chunk.length;
    this.frames += frames;
  }

  finish(): ArrayBuffer {
    const header = buildWavHeader(this.data, this.sampleRate, this.channels);
    return concatChunks(this.chunks, header, this.data);
  }
}

/** One-shot encode of a complete planar take (used by tests and simple paths). */
export function encodeWav(
  planar: ReadonlyArray<Float32Array>,
  sampleRate: number,
  channels = planar.length || 2,
): ArrayBuffer {
  const frames = planar.reduce((max, channel) => Math.max(max, channel.length), 0);
  const encoder = new Wav24Encoder(sampleRate, channels);
  encoder.push(planar, frames);
  return encoder.finish();
}
