import { describe, expect, it } from 'vitest';
import type { ProfileAverages } from 'm2d-engine';
import { describeResult, isSoftware, metricsOf, repeatOf } from '../src/results.ts';
import type { BenchResult, Repeat } from '../src/results.ts';

function averages(cpuMs: number, gpu: ProfileAverages['gpu'] = { webgl2: { totalMs: 5, spans: {} } }): ProfileAverages {
  return { frames: 60, cpuMs, unaccountedMs: cpuMs / 10, zones: [{ name: 'draw world', ms: cpuMs / 2, calls: 1, inside: [] }], gpu, counters: {}, gauges: {}, rows: [] };
}

const repeat = (frameMs: number, recorded: ProfileAverages | null = averages(2)): Repeat => ({ outside: { cpuMs: 2, frameMs }, recorded });

describe('a repeat', () => {
  it('is the median frame, so one hiccup does not move it', () => {
    const samples = [10, 11, 12, 13, 400].map((frameMs) => ({ frameMs, cpuMs: frameMs / 10 }));
    expect(repeatOf(samples, null)).toEqual({ outside: { frameMs: 12, cpuMs: 1.2 }, recorded: null });
  });
});

describe('the metrics', () => {
  it('are one number from each repeat', () => {
    expect(Object.fromEntries(metricsOf([repeat(10), repeat(12)]))).toEqual({
      'frame (recorder off)': [10, 12], 'CPU (recorder off)': [2, 2], 'CPU (recorded)': [2, 2], 'GPU (webgl2)': [5, 5], 'zone: draw world': [1, 1]
    });
  });

  it('leave out what some repeat could not measure', () => {
    const names = [...metricsOf([repeat(10), repeat(12, averages(2, { webgl2: 'unavailable' }))]).keys()];
    expect(names).not.toContain('GPU (webgl2)');
    expect(names).toContain('CPU (recorded)');
  });

  it('of an engine without the recorder are the ones from outside', () => {
    expect([...metricsOf([repeat(10, null)]).keys()]).toEqual(['frame (recorder off)', 'CPU (recorder off)']);
  });
});

describe('a result', () => {
  it('reads as medians with their spread, and what no zone names', () => {
    const result: BenchResult = {
      version: 1, commit: 'abc1234', date: '', settings: { width: 1280, height: 720, scale: 1, frames: 60 },
      machine: { webgl: 'GL', webgpu: 'GPU', platform: 'darwin', cpu: 'CPU', browser: 'Chrome' },
      scenes: { yard: [repeat(10), repeat(11), repeat(14)] }
    };
    const text = describeResult(result);
    expect(text).toContain('yard, 3 repeats');
    expect(text).toMatch(/frame \(recorder off\) +11\.000 +±2\.000/);
    expect(text).toMatch(/CPU in no zone +10\.0%/);
  });
});

it.each([
  ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)))', true],
  ['llvmpipe (LLVM 17, 256 bits)', true],
  ['Microsoft Basic Render Driver', true],
  ['ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Max)', false],
  ['none', false]
])('%s is software: %s', (adapter, software) => {
  expect(isSoftware(adapter)).toBe(software);
});
