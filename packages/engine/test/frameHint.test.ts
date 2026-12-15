import { describe, expect, it } from 'vitest';
import { frameHint, hintText } from '../src/core/profiler/hint.ts';
import type { ProfiledFrame, ProfiledZone } from '../src/core/profiler/profiler.ts';

/** What limits a frame, read off recorded frames. */

function frame({ frameMs = 16.7, cpuMs, gpuMs, ticks = 1, tickMs = 0.5 }: { frameMs?: number | null; cpuMs: number; gpuMs?: number | 'unavailable'; ticks?: number; tickMs?: number }): ProfiledFrame {
  const zones: ProfiledZone[] = [{ name: 'simulation', start: 0, ms: ticks * tickMs, depth: 0 }];
  for (let i = 0; i < ticks; i++) zones.push({ name: 'tick', start: i * tickMs, ms: tickMs, depth: 1 });
  zones.push({ name: 'draw world', start: ticks * tickMs, ms: cpuMs - ticks * tickMs, depth: 0 });
  const gpu: ProfiledFrame['gpu'] = gpuMs === undefined ? {} : { webgl2: gpuMs === 'unavailable' ? gpuMs : { totalMs: gpuMs, spans: [] } };
  return { frame: 0, start: 0, frameMs, cpuMs, unaccountedMs: 0, truncated: false, zones, counters: {}, gauges: {}, tables: {}, gpu };
}

const many = (each: ProfiledFrame) => Array.from({ length: 10 }, () => each);

describe('frameHint', () => {
  it('is CPU-bound when the CPU fills the frame', () => {
    const hint = frameHint(many(frame({ frameMs: 33, cpuMs: 30, gpuMs: 5 })))!;
    expect(hint).toMatchObject({ limit: 'cpu', frameMs: 33, cpuMs: 30, gpuMs: 5, ticksPerFrame: 1 });
    expect(hintText(hint)).toBe('CPU-bound');
  });

  it('is GPU-bound when the GPU takes longer than the CPU', () => {
    expect(frameHint(many(frame({ frameMs: 33, cpuMs: 4, gpuMs: 30 })))!.limit).toBe('gpu');
  });

  it('adds up every clock: a 3D world and its HUD share one GPU', () => {
    const both = frame({ frameMs: 20, cpuMs: 8, gpuMs: 6 });
    both.gpu.webgpu = { totalMs: 9, spans: [] };
    expect(frameHint(many(both))).toMatchObject({ limit: 'gpu', gpuMs: 15 });
  });

  it('is catching up when a frame runs several ticks and they are most of its CPU', () => {
    const hint = frameHint(many(frame({ frameMs: 50, cpuMs: 45, gpuMs: 3, ticks: 3, tickMs: 14 })))!;
    expect(hint.limit).toBe('ticks');
    expect(hintText(hint)).toBe('catching up: 3.0 ticks a frame');
  });

  it('is not catching up on several cheap ticks, as a 30 Hz display runs', () => {
    expect(frameHint(many(frame({ frameMs: 33, cpuMs: 30, ticks: 2, tickMs: 1 })))!.limit).toBe('cpu');
  });

  it('waits for the display when neither is busy for most of the frame', () => {
    const hint = frameHint(many(frame({ frameMs: 16.7, cpuMs: 4, gpuMs: 6 })))!;
    expect(hint.limit).toBe('display');
    expect(hintText(hint)).toBe('waiting for the display');
  });

  it('has no GPU time where no clock timed a frame, and calls the CPU the limit', () => {
    expect(frameHint(many(frame({ frameMs: 20, cpuMs: 18, gpuMs: 'unavailable' })))).toMatchObject({ limit: 'cpu', gpuMs: null });
  });

  it('reads the median frame, so one slow frame does not move it', () => {
    const frames = many(frame({ frameMs: 16.7, cpuMs: 4 }));
    frames.push(frame({ frameMs: 400, cpuMs: 4 }));
    expect(frameHint(frames)).toMatchObject({ frameMs: 16.7, limit: 'display' });
  });

  it('is null until a frame has a length', () => {
    expect(frameHint([])).toBe(null);
    expect(frameHint([frame({ frameMs: null, cpuMs: 4 })])).toBe(null);
  });
});
