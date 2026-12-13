import { describe, it, expect } from 'vitest';
import { lightFor, meshFor, placeLight } from '../src/core/presentation3d.ts';
import type { MeshConfig } from '../src/core/sceneSchema.ts';

describe('3D mesh and light blocks', () => {
  it('reads an axis an offset or a direction leaves out as zero', () => {
    expect(meshFor({ shape: 'box', offset: { y: -0.5 } } as MeshConfig).offset).toEqual({ x: 0, y: -0.5, z: 0 });

    const light = lightFor({ type: 'spot', offset: { y: 2 }, direction: { x: 1 } });
    expect(light.direction).toEqual({ x: 1, y: 0, z: 0 });
    expect(placeLight(light, { x: 3, y: 0, z: 4 }).position).toEqual({ x: 3, y: 2, z: 4 });
  });

  it('leaves a block without them without them', () => {
    expect(meshFor({ shape: 'box' } as MeshConfig)).not.toHaveProperty('offset');
    expect(lightFor({ type: 'point' })).not.toHaveProperty('direction');
  });
});
