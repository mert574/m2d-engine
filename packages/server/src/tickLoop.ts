/** What the loop waits with; a test passes one that wakes on a coarse grid. */
export interface TickTimer {
  now(): number;
  sleep(ms: number, wake: () => void): void;
  /** Wakes as soon as pending messages have been handled. */
  soon(wake: () => void): void;
}

export const nodeTimer: TickTimer = {
  now: () => performance.now(),
  sleep: (ms, wake) => { setTimeout(wake, ms); },
  soon: (wake) => { setImmediate(wake); }
};

const RECENT_WAKES = 30;

export interface TickLoopOptions {
  timer?: TickTimer;
  /** Most ticks run in one wake-up; a longer stall drops the backlog. */
  maxCatchUp?: number;
  /** The most a wake-up may spin before a tick, in milliseconds. */
  maxSpinMs?: number;
}

/**
 * Runs `tick` every `stepMs`, passing how late it began.
 *
 * A timer wakes late by up to its resolution: about a millisecond on Linux
 * and macOS, 15.6 ms on Windows. The loop wakes as early as most recent
 * wake-ups overshot, at most `maxSpinMs`, and yields until the tick is due,
 * so a coarse timer costs a few percent of a core, not most of it.
 */
export class TickLoop {
  readonly #step: number;
  readonly #tick: (lateMs: number) => void;
  readonly #timer: TickTimer;
  readonly #maxCatchUp: number;
  readonly #maxSpin: number;
  #origin = 0;
  #done = 0;
  readonly #overshoots: number[] = [];
  #nextOvershoot = 0;
  #margin = 0;
  #stopped = true;

  constructor(stepMs: number, tick: (lateMs: number) => void, { timer = nodeTimer, maxCatchUp = 5, maxSpinMs = 4 }: TickLoopOptions = {}) {
    this.#step = stepMs;
    this.#tick = tick;
    this.#timer = timer;
    this.#maxCatchUp = maxCatchUp;
    this.#maxSpin = maxSpinMs;
  }

  /** How early the loop wakes before a tick is due. */
  get marginMs(): number {
    return this.#margin;
  }

  start(): void {
    this.#stopped = false;
    this.#origin = this.#timer.now();
    this.#done = 0;
    this.#wake();
  }

  stop(): void {
    this.#stopped = true;
  }

  #due(tick: number): number {
    return this.#origin + tick * this.#step;
  }

  #wake = (): void => {
    if (this.#stopped) return;
    const timer = this.#timer;
    const owed = Math.floor((timer.now() - this.#origin) / this.#step) - this.#done;
    const run = Math.min(owed, this.#maxCatchUp);
    for (let i = 0; i < run && !this.#stopped; i++) {
      this.#tick(timer.now() - this.#due(this.#done + 1));
      this.#done++;
    }
    if (owed > this.#maxCatchUp) this.#origin = timer.now() - this.#done * this.#step;
    if (this.#stopped) return;
    const wait = this.#due(this.#done + 1) - timer.now() - this.marginMs;
    if (wait <= 0) {
      timer.soon(this.#wake);
      return;
    }
    const expected = timer.now() + wait;
    timer.sleep(wait, () => {
      this.#learn(timer.now() - expected);
      this.#wake();
    });
  };

  /** The margin covers four in five of the last wake-ups: covering the rare slow one would spin on every tick. */
  #learn(overshoot: number): void {
    this.#overshoots[this.#nextOvershoot] = Math.max(0, overshoot);
    this.#nextOvershoot = (this.#nextOvershoot + 1) % RECENT_WAKES;
    const sorted = this.#overshoots.toSorted((a, b) => a - b);
    this.#margin = Math.min(sorted[Math.floor(sorted.length * 0.8)]!, this.#maxSpin);
  }
}
