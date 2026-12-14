import { describe, expect, it } from 'vitest';
import { timesOf } from '../src/core/renderers/webgpu/gpuTimer.ts';

const stamps = (...ms: number[]) => BigUint64Array.from(ms, (value) => BigInt(value * 1e6));

describe('the times of a frame\'s passes', () => {
  it('start from the first pass, wherever the GPU\'s clock stands', () => {
    expect(timesOf(['cull', 'main'], stamps(5000, 5001, 5001, 5004))).toEqual({
      totalMs: 4,
      spans: [{ name: 'cull', start: 0, ms: 1 }, { name: 'main', start: 1, ms: 3 }]
    });
  });

  it('make one span of the passes with one name', () => {
    expect(timesOf(['shadows', 'shadows', 'main'], stamps(1, 2, 2, 4, 4, 5))).toMatchObject({
      spans: [{ name: 'shadows', start: 0, ms: 3 }, { name: 'main', start: 3, ms: 1 }]
    });
  });

  it('count time two passes share once in the total', () => {
    const times = timesOf(['shadows', 'main'], stamps(1, 5, 3, 7));
    expect(times).toMatchObject({ totalMs: 6, spans: [{ ms: 4 }, { ms: 4 }] });
  });

  it('leave out the GPU\'s wait between two submits', () => {
    expect(timesOf(['main', 'other views'], stamps(1, 2, 12, 13))).toMatchObject({ totalMs: 2 });
  });

  it('are unavailable when the GPU left a pass unstamped or its clock ran backwards', () => {
    expect(timesOf(['cull', 'main'], stamps(5, 6, 0, 0))).toBe('unavailable');
    expect(timesOf(['cull', 'main'], stamps(5, 6, 8, 7))).toBe('unavailable');
  });
});
