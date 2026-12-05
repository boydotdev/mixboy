import { Wav24Encoder, MAX_WAV_DATA_BYTES } from "./wav";

/**
 * A small pool of incremental {@link Wav24Encoder}s keyed by bus index. Both the
 * off-thread encoder worker and the inline fallback drive this, so the exact
 * same byte-for-byte encoding runs whether or not a Worker is available. It is
 * pure (typed arrays only) and therefore directly unit-testable.
 */
export class WavEncoderPool {
  private readonly encoders = new Map<number, Wav24Encoder>();

  open(bus: number, sampleRate: number, channels = 2, maxDataBytes = MAX_WAV_DATA_BYTES): void {
    this.encoders.set(bus, new Wav24Encoder(sampleRate, channels, maxDataBytes));
  }

  /** Append a planar block. Throws (RangeError) if the RIFF size guard trips. */
  block(bus: number, planar: ReadonlyArray<Float32Array>, frames: number): void {
    const encoder = this.encoders.get(bus);
    if (!encoder) throw new Error(`No open WAV encoder for bus ${bus}.`);
    encoder.push(planar, frames);
  }

  frameCount(bus: number): number {
    return this.encoders.get(bus)?.frameCount ?? 0;
  }

  dataBytes(bus: number): number {
    return this.encoders.get(bus)?.dataBytes ?? 0;
  }

  finish(bus: number): ArrayBuffer {
    const encoder = this.encoders.get(bus);
    if (!encoder) throw new Error(`No open WAV encoder for bus ${bus}.`);
    const buffer = encoder.finish();
    this.encoders.delete(bus);
    return buffer;
  }

  abort(): void {
    this.encoders.clear();
  }
}
