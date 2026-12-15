import { describe, expect, it } from 'vitest';
import { GpuMemory, memoryReport, textureBytes } from '../src/core/renderers/gpuMemory.ts';
import { Profiler } from '../src/core/profiler/profiler.ts';

type Shape = Pick<GPUTexture, 'width' | 'height' | 'depthOrArrayLayers' | 'mipLevelCount' | 'sampleCount' | 'dimension' | 'format'>;
const texture = (shape: Partial<Shape>) => ({
  width: 1, height: 1, depthOrArrayLayers: 1, mipLevelCount: 1, sampleCount: 1, dimension: '2d', format: 'rgba8unorm', ...shape
}) as GPUTexture;

describe('textureBytes', () => {
  it.each([
    ['one level', { width: 64, height: 32 }, 64 * 32 * 4],
    ['a half-float target', { width: 10, height: 10, format: 'rgba16float' }, 800],
    ['a full mip chain: 4x4, 2x2, 1x1', { width: 4, height: 4, mipLevelCount: 3 }, (16 + 4 + 1) * 4],
    ['a chain on a wide texture stops halving the short side at 1', { width: 8, height: 2, mipLevelCount: 4 }, (16 + 4 + 2 + 1) * 4],
    ['every sample of a multisampled target', { width: 8, height: 8, sampleCount: 4, format: 'depth24plus' }, 8 * 8 * 4 * 4],
    ['every layer, with its own chain', { width: 4, height: 4, depthOrArrayLayers: 6, mipLevelCount: 2 }, (16 + 4) * 4 * 6],
    ['a 3D texture halves its depth too', { width: 4, height: 4, depthOrArrayLayers: 4, mipLevelCount: 2, dimension: '3d' }, (64 + 8) * 4],
    ['16-byte blocks, a partial block counted whole', { width: 6, height: 6, format: 'bc7-rgba-unorm' }, 4 * 16],
    ['8-byte blocks', { width: 8, height: 8, format: 'bc1-rgba-unorm' }, 4 * 8],
    ['ASTC 4x4', { width: 16, height: 16, mipLevelCount: 5, format: 'astc-4x4-unorm-srgb' }, (16 + 4 + 1 + 1 + 1) * 16]
  ] as const)('%s', (_, shape, bytes) => {
    expect(textureBytes(texture(shape as Partial<Shape>))).toBe(bytes);
  });

  it('refuses a format it has no size for, rather than guessing', () => {
    expect(() => textureBytes(texture({ format: 'astc-8x8-unorm' }))).toThrow(/no size/);
  });
});

describe('GpuMemory', () => {
  it('totals by kind, replaces an item set again, and forgets a freed one', () => {
    const memory = new GpuMemory();
    const [a, b, c] = [{}, {}, {}];
    memory.set(a, 'textures', 'a', 100);
    memory.set(b, 'render targets', 'b', 40);
    memory.set(c, 'textures', 'c', 7);
    memory.set(a, 'textures', 'a', 300);
    expect(memory.totals()).toEqual({ textures: 307, geometry: 0, 'render targets': 40, buffers: 0 });
    memory.free(c);
    expect(memory.total).toBe(340);
    expect(memory.largest(1)).toEqual([{ kind: 'textures', label: 'a', bytes: 300 }]);
  });

  it('counts an included ledger, which clears on its own', () => {
    const memory = new GpuMemory();
    const ui = new GpuMemory();
    memory.include(ui);
    memory.set({}, 'buffers', 'own', 10);
    ui.set({}, 'textures', 'ui', 5);
    expect(memory.totals()).toMatchObject({ buffers: 10, textures: 5 });
    ui.clear();
    expect(memory.total).toBe(10);
  });

  it('gauges each kind at every recorded frame', () => {
    const memory = new GpuMemory();
    const profiler = new Profiler({ frames: 4, clock: () => 0 });
    memory.attach(profiler);
    profiler.level = 1;
    const item = {};
    memory.set(item, 'geometry', 'mesh', 2048);
    profiler.beginFrame();
    profiler.endFrame();
    memory.free(item);
    profiler.beginFrame();
    profiler.endFrame();
    const { frames, sources } = profiler.snapshot();
    expect(sources.gauges['GPU memory: geometry']).toMatchObject({ unit: 'bytes' });
    expect(frames.map(({ gauges }) => gauges['GPU memory: geometry'])).toEqual([2048, 0]);
  });

  it('reports the totals, then the largest items', () => {
    const memory = new GpuMemory();
    memory.set({}, 'textures', 'grass 1024x1024', 4 * 1024 * 1024);
    memory.set({}, 'buffers', 'frame', 1024 * 1024 / 2);
    expect(memoryReport(memory, 1)).toEqual([
      'GPU memory 4.5 MB',
      '  textures       4.0 MB',
      '  geometry       0.0 MB',
      '  render targets 0.0 MB',
      '  buffers        0.5 MB',
      'Largest',
      '  4.0 MB  grass 1024x1024, textures'
    ]);
  });
});
