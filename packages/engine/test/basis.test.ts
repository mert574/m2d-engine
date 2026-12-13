import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { initBasis, transcodeKTX2 } from '../src/core/renderers/webgpu/basis.ts';

/**
 * The transcoder on its own, without a GPU: the wasm starts, and a file
 * comes out in every format an adapter may ask for. `webgpu.smoke.test.ts`
 * draws what it makes.
 */
const blue = new Uint8Array(readFileSync(new URL('./fixtures/textures/blue.ktx2', import.meta.url)));

describe('the KTX2 transcoder', () => {
  it('decodes a file to plain pixels, every mip it carries', async () => {
    const { width, height, mips } = transcodeKTX2(await initBasis(), blue, 'rgba8');
    expect([width, height]).toEqual([16, 16]);
    expect(mips!.map((mip) => mip.length)).toEqual([16, 8, 4, 2, 1].map((size) => size * size * 4));
    for (const mip of mips!) {
      for (let i = 0; i < mip.length; i += 4) {
        expect(mip[i + 2]).toBeGreaterThan(mip[i]! + 100);
        expect(mip[i + 3]).toBe(255);
      }
    }
  });

  it.each(['bc7', 'astc', 'etc2'] as const)('makes %s blocks, sixteen bytes for each four by four pixels', async (target) => {
    const { mips } = transcodeKTX2(await initBasis(), blue, target);
    expect(mips!.map((mip) => mip.length)).toEqual([256, 64, 16, 16, 16]);
    expect(mips!.every((mip) => mip.some((byte) => byte !== 0))).toBe(true);
  });

  it('refuses what is not a KTX2 file by name, and goes on working', async () => {
    const basis = await initBasis();
    expect(() => transcodeKTX2(basis, new Uint8Array(100), 'rgba8', 'junk.ktx2')).toThrow(/junk\.ktx2/);
    expect(transcodeKTX2(basis, blue, 'rgba8').width).toBe(16);
  });

  it('takes file after file, freeing each', async () => {
    const basis = await initBasis();
    for (let i = 0; i < 200; i++) transcodeKTX2(basis, blue, 'rgba8');
    expect(transcodeKTX2(basis, blue, 'rgba8').mips).toHaveLength(5);
  });
});
