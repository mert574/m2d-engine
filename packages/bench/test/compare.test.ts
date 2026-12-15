import { describe, expect, it } from 'vitest';
import { compareResults, describeDifferences } from '../src/compare.ts';
import type { BenchResult } from '../src/results.ts';

function result(commit: string, frames: readonly number[], change: Partial<BenchResult> = {}): BenchResult {
  return {
    version: 1, commit, date: '', settings: { width: 1280, height: 720, scale: 1, frames: 60 },
    machine: { webgl: 'GL', webgpu: 'GPU', platform: 'darwin', cpu: 'CPU', browser: 'Chrome' },
    scenes: { yard: frames.map((frameMs) => ({ outside: { frameMs, cpuMs: 1 }, recorded: null })) },
    ...change
  };
}

const frameDifference = (before: readonly number[], after: readonly number[]) =>
  compareResults(result('a', before), result('b', after)).find(({ metric }) => metric === 'frame (recorder off)')!;

describe('a difference', () => {
  const before = [10, 10.2, 10.1, 9.9, 10.3];

  it('is real when it is larger than both spreads, whichever way it goes', () => {
    expect(frameDifference(before, before.map((ms) => ms + 1))).toEqual({ scene: 'yard', metric: 'frame (recorder off)', before: 10.1, after: 11.1, real: true });
    expect(frameDifference(before, before.map((ms) => ms - 1)).real).toBe(true);
  });

  it('is not real between a result and itself', () => {
    expect(frameDifference(before, before).real).toBe(false);
  });

  it('is not real while a repeat of one side falls among the other side\'s', () => {
    expect(frameDifference(before, [11, 11.1, 11.2, 11.3, 10.2]).real).toBe(false);
  });

  it('is not real with too few repeats to know the noise', () => {
    expect(frameDifference([10, 10], [20, 20]).real).toBe(false);
    expect(describeDifferences(result('a', [10, 10]), result('b', [20, 20]))).toContain('Fewer than three repeats');
  });
});

describe('two results', () => {
  it('compare the scenes and measurements both have', () => {
    const recorded = { frames: 60, cpuMs: 1, unaccountedMs: 0, zones: [], gpu: {}, counters: {}, gauges: {}, rows: [] };
    const now = result('b', [10, 10, 10]);
    now.scenes.yard = now.scenes.yard!.map((repeat) => ({ ...repeat, recorded }));
    now.scenes.lot = now.scenes.yard;
    expect(compareResults(result('a', [10, 10, 10]), now).map(({ scene, metric }) => `${scene}: ${metric}`))
      .toEqual(['yard: frame (recorder off)', 'yard: CPU (recorder off)']);
  });

  it('from different machines or settings are refused', () => {
    const before = result('a', [10, 10, 10]);
    expect(() => compareResults(before, result('b', [10, 10, 10], { machine: { ...before.machine, webgpu: 'another' } }))).toThrow(/different conditions/);
    expect(() => compareResults(before, result('b', [10, 10, 10], { settings: { ...before.settings, frames: 9 } }))).toThrow(/different conditions/);
  });

  it('read as a table with the real differences marked', () => {
    const text = describeDifferences(result('a', [10, 10.1, 10.2]), result('b', [12, 12.1, 12.2]));
    expect(text).toMatch(/\* frame \(recorder off\) +10\.100 -> +12\.100 +\+2\.000 \(\+19\.8%\)/);
    expect(text).toMatch(/ {2}CPU \(recorder off\) +1\.000 -> +1\.000/);
    expect(text).toContain('1 of 2 measurements');
  });
});
