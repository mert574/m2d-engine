import { createCanvasElement } from '../../src/testing/environment.ts';
import { SpriteSheet } from '../../src/core/spriteSheet.ts';

export const TILE = 16;

/** Distinct, widely separated colors so tile selection failures are unambiguous. */
export const TILE_COLORS = {
  topLeft: '#ff0000',
  topRight: '#00ff00',
  bottomLeft: '#0000ff',
  bottomRight: '#ffff00'
};

/**
 * A 2x2 spritesheet of solid 16px tiles:
 *   (0,0) red    (1,0) green
 *   (0,1) blue   (1,1) yellow
 * Drawing tile (tileX, tileY) must produce exactly that color.
 */
export function makeTileSheet(): HTMLCanvasElement {
  const canvas = createCanvasElement(TILE * 2, TILE * 2);
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = TILE_COLORS.topLeft;
  ctx.fillRect(0, 0, TILE, TILE);
  ctx.fillStyle = TILE_COLORS.topRight;
  ctx.fillRect(TILE, 0, TILE, TILE);
  ctx.fillStyle = TILE_COLORS.bottomLeft;
  ctx.fillRect(0, TILE, TILE, TILE);
  ctx.fillStyle = TILE_COLORS.bottomRight;
  ctx.fillRect(TILE, TILE, TILE, TILE);

  return canvas;
}

/**
 * A single tile whose left half is red and right half is blue, with a
 * cyan top stripe. Mirroring is detectable on both axes.
 */
export function makeAsymmetricTile(): HTMLCanvasElement {
  const canvas = createCanvasElement(TILE, TILE);
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, TILE / 2, TILE);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(TILE / 2, 0, TILE / 2, TILE);
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(0, 0, TILE, 4);

  return canvas;
}

/**
 * Two pixels, red then blue, as a texture for the 3D renderer. Decoded with
 * the options the engine's loaders use: with the defaults, Chromium on
 * SwiftShader gives WebGPU an invalid texture for a bitmap of a drawn canvas.
 */
export function makeRedBlueBitmap(): Promise<ImageBitmap> {
  const canvas = new OffscreenCanvas(2, 1);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 1, 1);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(1, 0, 1, 1);
  return createImageBitmap(canvas, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
}

/** A solid image of arbitrary size. */
export function makeSolidImage(width: number, height: number, color: string): HTMLCanvasElement {
  const canvas = createCanvasElement(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas;
}

/**
 * An image split into four quadrant colors, for source sub-rect tests.
 */
export function makeQuadrantImage(size = 32): HTMLCanvasElement {
  const canvas = createCanvasElement(size, size);
  const ctx = canvas.getContext('2d')!;
  const h = size / 2;

  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, h, h);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(h, 0, h, h);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(0, h, h, h);
  ctx.fillStyle = '#ffff00';
  ctx.fillRect(h, h, h, h);

  return canvas;
}

/**
 * A real SpriteSheet for drawAnimation tests. The engine's own class rather
 * than a look-alike: a stand-in with its own idea of what an animation holds
 * is what let `drawAnimation` read a field the class never had (Nov 2026).
 * `game` is null because drawing through the renderer contract never asks
 * for it; `SpriteSheet.draw` is what needs a game.
 */
export function makeAnimatedSprite(): SpriteSheet {
  const sheet = new SpriteSheet(makeTileSheet(), TILE, TILE, null);
  sheet.define('idle', 0, 0);   // red, frame 1 -> green
  sheet.define('walk', 0, 1);   // blue, frame 1 -> yellow
  return sheet;
}
