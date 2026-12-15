import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Document } from '@gltf-transform/core';
import sharp from 'sharp';
import { foldAlpha } from '../src/pipeline/compile.ts';

/** A 16x16 colour image, and beside it an alpha map half clear and half solid. */
async function images(dir: string) {
  const colour = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  const mask = Buffer.alloc(16 * 16 * 3);
  for (let i = 0; i < 16 * 8 * 3; i++) mask[i] = 255;
  writeFileSync(join(dir, 'thing_alpha_1k.png'), await sharp(mask, { raw: { width: 16, height: 16, channels: 3 } }).png().toBuffer());
  return colour;
}

describe('folding alpha maps', () => {
  // The compiler reports each material it re-marks, which belongs in an
  // asset build's output and not in the suite's.
  let reported: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { reported = vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { reported.mockRestore(); });

  it('gives a shared atlas\'s map to the material marked as cut out, not to the opaque body beside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-alpha-'));
    try {
      const doc = new Document();
      const texture = doc.createTexture('atlas').setImage(await images(dir)).setMimeType('image/jpeg').setURI('thing_diff_1k.jpg');
      const body = doc.createMaterial('body').setBaseColorTexture(texture);
      const glass = doc.createMaterial('glass').setAlphaMode('BLEND').setBaseColorTexture(texture);
      await foldAlpha(doc, dir);
      // The street lamp: its body read the glass's map and drew the whole lamp blended.
      expect(body.getAlphaMode()).toBe('OPAQUE');
      expect(glass.getAlphaMode()).toBe('MASK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a cut-out from the colour map\'s own alpha when no map lies beside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-alpha-'));
    try {
      const rgba = Buffer.alloc(16 * 16 * 4, 128);
      for (let i = 3; i < rgba.length / 2; i += 4) rgba[i] = 0;
      const png = await sharp(rgba, { raw: { width: 16, height: 16, channels: 4 } }).png().toBuffer();
      // On disk too, as a pack unzips: it is the colour, not an alpha map.
      writeFileSync(join(dir, 'leaves_baseColor.png'), png);
      const doc = new Document();
      const texture = doc.createTexture('leaves').setImage(png).setMimeType('image/png').setURI('leaves_baseColor.png');
      // Sketchfab's leaf cards: marked blended, the cut-out in the colour map.
      const leaves = doc.createMaterial('leaves').setAlphaMode('BLEND').setBaseColorTexture(texture);
      await foldAlpha(doc, dir);
      expect(leaves.getAlphaMode()).toBe('MASK');
      expect(leaves.getAlphaCutoff()).toBe(0.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a material opaque whose map is solid but for a soft pixel, and blends one soft all over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-alpha-'));
    try {
      const doc = new Document();
      const colour = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#808080' } }).jpeg().toBuffer();
      const material = async (name: string, alpha: (i: number) => number) => {
        const grey = Buffer.alloc(16 * 16 * 3);
        for (let i = 0; i < grey.length; i++) grey[i] = alpha(Math.floor(i / 3));
        writeFileSync(join(dir, `${name}_alpha_1k.png`), await sharp(grey, { raw: { width: 16, height: 16, channels: 3 } }).png().toBuffer());
        const texture = doc.createTexture(name).setImage(colour).setMimeType('image/jpeg').setURI(`${name}_diff_1k.jpg`);
        return doc.createMaterial(name).setBaseColorTexture(texture);
      };
      // The chain-link fence's posts: a few anti-aliased pixels drew every post blended.
      const posts = await material('posts', (pixel) => pixel === 0 ? 200 : 255);
      const glass = await material('glass', () => 120);
      await foldAlpha(doc, dir);
      expect(posts.getAlphaMode()).toBe('OPAQUE');
      expect(glass.getAlphaMode()).toBe('BLEND');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives an opaque-marked material its own map when the texture is its alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-alpha-'));
    try {
      const doc = new Document();
      const texture = doc.createTexture('twig').setImage(await images(dir)).setMimeType('image/jpeg').setURI('thing_diff_1k.jpg');
      // The pine: its needle cut-out ships beside a material marked opaque.
      const twig = doc.createMaterial('twig').setBaseColorTexture(texture);
      await foldAlpha(doc, dir);
      expect(twig.getAlphaMode()).toBe('MASK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
