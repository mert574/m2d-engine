import { summarize } from './summary.ts';
import type { GpuTimes, ProfiledFrame } from './profiler.ts';

/**
 * What limits the frame: the CPU, the GPU, the simulation catching up on
 * ticks, or nothing (the frame waits for the display).
 */
export type FrameLimit = 'cpu' | 'gpu' | 'ticks' | 'display';

export interface FrameHint {
  limit: FrameLimit;
  /** Median frame length, in milliseconds. */
  frameMs: number;
  cpuMs: number;
  /** Every GPU clock's time added up, or null when no clock timed these frames. */
  gpuMs: number | null;
  ticksPerFrame: number;
}

/** Busy for less than this share of the frame, the frame is waiting on the display. */
const BUSY_SHARE = 0.75;

/** What limited the frames, on average. Null when none has a length yet. */
export function frameHint(frames: readonly ProfiledFrame[]): FrameHint | null {
  const timed = frames.filter((frame) => frame.frameMs !== null);
  const lengths = summarize(timed.map((frame) => frame.frameMs!));
  if (!lengths) return null;
  const cpuMs = mean(timed.map((frame) => frame.cpuMs));
  const gpuMs = gpuTotal(timed);
  const ticksPerFrame = mean(timed.map((frame) => frame.zones.filter((zone) => zone.name === 'tick').length));
  const simulationMs = mean(timed.map((frame) => zoneMs(frame, 'simulation')));
  return { limit: limitOf(), frameMs: lengths.median, cpuMs, gpuMs, ticksPerFrame };

  function limitOf(): FrameLimit {
    if (ticksPerFrame > 1 && simulationMs > cpuMs / 2) return 'ticks';
    if (Math.max(cpuMs, gpuMs ?? 0) < lengths!.median * BUSY_SHARE) return 'display';
    return gpuMs !== null && gpuMs > cpuMs ? 'gpu' : 'cpu';
  }
}

/** The hint as a line to read. */
export function hintText({ limit, ticksPerFrame }: FrameHint): string {
  switch (limit) {
    case 'cpu': return 'CPU-bound';
    case 'gpu': return 'GPU-bound';
    case 'ticks': return `catching up: ${ticksPerFrame.toFixed(1)} ticks a frame`;
    case 'display': return 'waiting for the display';
  }
}

/** Every clock's time for a frame added up, or null when no clock timed it. */
export function gpuMs(frame: ProfiledFrame): number | null {
  const timed = Object.values(frame.gpu).filter((times): times is GpuTimes => times !== 'unavailable');
  return timed.length ? timed.reduce((sum, times) => sum + times.totalMs, 0) : null;
}

function gpuTotal(frames: readonly ProfiledFrame[]): number | null {
  const totals = frames.flatMap((frame) => gpuMs(frame) ?? []);
  return totals.length ? mean(totals) : null;
}

function zoneMs(frame: ProfiledFrame, name: string): number {
  return frame.zones.reduce((sum, zone) => zone.name === name && zone.depth === 0 ? sum + zone.ms : sum, 0);
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
