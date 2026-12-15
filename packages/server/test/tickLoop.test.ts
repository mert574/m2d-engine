import { describe, it, expect } from 'vitest';
import { TickLoop } from '../src/tickLoop.ts';
import type { TickTimer } from '../src/tickLoop.ts';

const STEP = 1000 / 60;
const WINDOWS_GRID = 15.625;

/** A virtual clock whose sleeps end on the next `wakeAt` the timer allows, and whose yields cost `yieldMs`. */
function fakeTimer(wakeAt: (due: number) => number, yieldMs = 0.05) {
  let now = 0;
  let spun = 0;
  const queue: { at: number; wake: () => void }[] = [];
  const schedule = (at: number, wake: () => void) => {
    queue.push({ at, wake });
    queue.sort((a, b) => a.at - b.at);
  };
  const timer: TickTimer = {
    now: () => now,
    sleep: (ms, wake) => schedule(wakeAt(now + ms), wake),
    soon: (wake) => {
      spun += yieldMs;
      schedule(now + yieldMs, wake);
    }
  };
  return {
    timer,
    get spunMs() { return spun; },
    advance(ms: number) { now += ms; },
    run(until: () => boolean) {
      while (!until() && queue.length) {
        const next = queue.shift()!;
        now = Math.max(now, next.at);
        next.wake();
      }
      return now;
    }
  };
}

function play(clock: ReturnType<typeof fakeTimer>, ticks: number, onTick: (index: number) => void = () => {}) {
  const late: number[] = [];
  const loop = new TickLoop(STEP, (ms) => {
    late.push(ms);
    onTick(late.length);
    clock.advance(0.1);
  }, { timer: clock.timer });
  loop.start();
  const elapsed = clock.run(() => late.length >= ticks);
  loop.stop();
  const mean = late.reduce((sum, ms) => sum + ms, 0) / late.length;
  return { late, mean, spinShare: clock.spunMs / elapsed };
}

describe('the tick loop', () => {
  it("on Windows' 15.6 ms timer, begins ticks about half as late as the timer alone, spinning a few percent of the time", () => {
    const clock = fakeTimer((due) => Math.ceil(due / WINDOWS_GRID) * WINDOWS_GRID);
    const { mean, spinShare } = play(clock, 1200);
    // Sleeping to the due time alone is late by half the grid, 7.8 ms.
    expect(mean).toBeLessThan(5);
    expect(spinShare).toBeLessThan(0.06);
  });

  it('on a fine timer that now and then wakes a quantum late, begins ticks on time and spins little', () => {
    let wakes = 0;
    const clock = fakeTimer((due) => due + (++wakes % 20 === 0 ? WINDOWS_GRID : 0.4 + (wakes % 3) * 0.2));
    const { late, spinShare } = play(clock, 600);
    expect(late.slice(60).filter((ms) => ms > 0.1).length).toBeLessThan(late.length / 15);
    expect(spinShare).toBeLessThan(0.06);
  });

  it('after a long stall, runs at most five ticks at once and drops the rest of the backlog', () => {
    const clock = fakeTimer((due) => due);
    const begun: number[] = [];
    play(clock, 40, (index) => {
      begun.push(clock.timer.now());
      if (index === 10) clock.advance(500);
    });
    const burst = begun.slice(10).filter((at) => at - begun[10]! < 1);
    expect(burst).toHaveLength(5);
    const after = begun.slice(15);
    for (let i = 1; i < after.length; i++) expect(after[i]! - after[i - 1]!).toBeGreaterThan(STEP - 1);
  });
});
