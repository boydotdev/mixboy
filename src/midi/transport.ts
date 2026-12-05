export const MIN_TRANSPORT_BPM = 30;
export const MAX_TRANSPORT_BPM = 300;
export const MIDI_CLOCKS_PER_BEAT = 24;

export interface MixBoyTransportSnapshot {
  playing: boolean;
  bpm: number;
  revision: number;
  positionBeats: number;
  changedAt: number;
}

export interface MixBoyClockPulse {
  pulse: number;
  at: number;
}

interface Scheduler {
  setInterval(callback: () => void, delay: number): number;
  clearInterval(handle: number): void;
}

export function clampTransportBpm(value: number): number {
  if (!Number.isFinite(value)) return 120;
  return Math.min(MAX_TRANSPORT_BPM, Math.max(MIN_TRANSPORT_BPM, Math.round(value * 10) / 10));
}

/** Monotonic transport authority. Clock pulses carry their intended timestamp so receivers can schedule accurately. */
export class MixBoyTransport {
  private state: MixBoyTransportSnapshot;
  private timer: number | null = null;
  private nextPulseAt = 0;
  private pulse = 0;

  constructor(
    bpm = 120,
    private readonly onState: (snapshot: MixBoyTransportSnapshot) => void = () => undefined,
    private readonly onPulse: (pulse: MixBoyClockPulse) => void = () => undefined,
    private readonly now: () => number = () => performance.now(),
    private readonly scheduler: Scheduler = window,
  ) {
    this.state = { playing: false, bpm: clampTransportBpm(bpm), revision: 0, positionBeats: 0, changedAt: this.now() };
  }

  snapshot(): MixBoyTransportSnapshot {
    const now = this.now();
    return { ...this.state, positionBeats: this.positionAt(now) };
  }

  play(): MixBoyTransportSnapshot {
    if (this.state.playing) return this.snapshot();
    const now = this.now();
    this.state = { ...this.state, playing: true, revision: this.state.revision + 1, changedAt: now };
    this.nextPulseAt = now;
    this.emitState();
    this.pump();
    this.timer = this.scheduler.setInterval(() => this.pump(), 5);
    return this.snapshot();
  }

  stop(): MixBoyTransportSnapshot {
    if (!this.state.playing) return this.snapshot();
    const now = this.now();
    this.state = {
      ...this.state,
      playing: false,
      positionBeats: this.positionAt(now),
      revision: this.state.revision + 1,
      changedAt: now,
    };
    this.clearTimer();
    this.emitState();
    return this.snapshot();
  }

  setBpm(value: number): MixBoyTransportSnapshot {
    const bpm = clampTransportBpm(value);
    if (bpm === this.state.bpm) return this.snapshot();
    const now = this.now();
    this.state = {
      ...this.state,
      bpm,
      positionBeats: this.positionAt(now),
      revision: this.state.revision + 1,
      changedAt: now,
    };
    if (this.state.playing) this.nextPulseAt = now + this.pulseInterval();
    this.emitState();
    return this.snapshot();
  }

  destroy(): void {
    this.clearTimer();
  }

  private positionAt(now: number): number {
    if (!this.state.playing) return this.state.positionBeats;
    return this.state.positionBeats + ((now - this.state.changedAt) * this.state.bpm) / 60_000;
  }

  private pulseInterval(): number {
    return 60_000 / (this.state.bpm * MIDI_CLOCKS_PER_BEAT);
  }

  private pump(): void {
    if (!this.state.playing) return;
    const horizon = this.now();
    let emitted = 0;
    while (this.nextPulseAt <= horizon && emitted < 8) {
      this.onPulse({ pulse: this.pulse++, at: this.nextPulseAt });
      this.nextPulseAt += this.pulseInterval();
      emitted += 1;
    }
    // A suspended tab may be minutes behind. Resume at the current musical time instead of flooding stale clocks.
    if (this.nextPulseAt < this.now() - 100) this.nextPulseAt = this.now() + this.pulseInterval();
  }

  private emitState(): void {
    this.onState(this.snapshot());
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.scheduler.clearInterval(this.timer);
    this.timer = null;
  }
}
