import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Entity } from '../../../src/core/entity.ts';
import { M2D } from '../../../src/core/m2d.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { WebGLRenderer } from '../../../src/core/renderers/webglRenderer.ts';
import { WebGPURenderer } from '../../../src/core/renderers/webgpuRenderer.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { initBasis, bestTranscodeTarget, transcodeKTX2 } from '../../../src/core/renderers/webgpu/basis.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { createCanvasElement, displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import { makeSolidImage } from '../../helpers/fixtures.ts';
import type { M2DOptions } from '../../../src/core/m2d.ts';
import type { MemoryKind } from '../../../src/core/renderers/gpuMemory.ts';

const W = 96, H = 72;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });
beforeAll(async () => {
  stubDocumentListeners();
  globalThis.requestAnimationFrame = () => 0;
  await initPhysics({ dimensions: 3 });
  await initWebGPU();
});
beforeEach(() => installWindowStub());

const row = (renderer: { memory: { totals(): Record<MemoryKind, number> } }, kind: MemoryKind) => renderer.memory.totals()[kind];

describe('a known texture moves its own row by its size', () => {
  it('2D: an image drawn, then the cache let go', () => {
    const renderer = new WebGLRenderer();
    renderer.init(createCanvasElement(W, H), { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const before = renderer.memory.totals();
    const image = makeSolidImage(64, 32, '#f80');
    renderer.beginFrame();
    renderer.drawImage({ image, x: 0, y: 0, width: 64, height: 32 });
    renderer.endFrame();
    expect(row(renderer, 'textures') - before.textures).toBe(64 * 32 * 4);
    expect(row(renderer, 'render targets')).toBe(before['render targets']);
    renderer.textures!.destroy();
    expect(row(renderer, 'textures')).toBe(before.textures);
  });

  it('2D: the render targets follow the canvas size', () => {
    const renderer = new WebGLRenderer();
    renderer.init(createCanvasElement(W, H), { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const targets = renderer.memory.largest(100).filter(({ kind }) => kind === 'render targets');
    // The scene and the light map, each with a stencil, and the drop shadow's pair are the size of the view.
    expect(targets.filter(({ bytes }) => bytes === W * H * 4).map(({ label }) => label).sort())
      .toEqual(['drop shadow', 'drop shadow between', 'light', 'light stencil', 'scene', 'scene stencil']);
    renderer.destroy();
    expect(renderer.memory.total).toBe(0);
  });

  it('3D: a compressed texture, then released', async () => {
    const renderer = new WebGPURenderer();
    renderer.init(displayCanvas(W, H), { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const response = await fetch(new URL('../../fixtures/textures/blue.ktx2', import.meta.url));
    const image = transcodeKTX2(await initBasis(), new Uint8Array(await response.arrayBuffer()), bestTranscodeTarget(renderer.device!));
    const before = renderer.memory.totals();
    renderer.textures!.get(image, { srgb: true });
    // 16x16 down to 1x1 is 16, 4, 1, 1 and 1 blocks; rgba8 when nothing compressed is offered.
    const bytes = image.base === 'rgba8' ? (256 + 64 + 16 + 4 + 1) * 4 : (16 + 4 + 1 + 1 + 1) * 16;
    expect(row(renderer, 'textures') - before.textures).toBe(bytes);
    expect(renderer.memory.largest(100).some(({ label }) => label === `image (${image.base}) 16x16`)).toBe(true);
    renderer.textures!.release(image);
    expect(renderer.memory.totals()).toEqual(before);
  });

  it('3D: its targets go with the renderer, and the UI context is counted with it', () => {
    const renderer = new WebGPURenderer();
    renderer.init(displayCanvas(W, H), { width: W, height: H });
    expect(row(renderer, 'render targets')).toBeGreaterThan(0);
    expect(renderer.uiBackend!.memory.total).toBeGreaterThan(0);
    expect(renderer.memory.total).toBeGreaterThan(renderer.uiBackend!.memory.total);
    renderer.destroy();
    expect(renderer.memory.total).toBe(0);
  });
});

describe('a level loaded and left', () => {
  const EMPTY = { version: SCENE_VERSION, type: 'level', name: 'empty', layers: [{ name: 'main', objects: [] }] };

  async function play(options: Partial<M2DOptions>, level: object, dimensions: 2 | 3) {
    const game = new M2D(displayCanvas(W, H), { width: W, height: H, performanceStats: false, ...options });
    cleanup.push(() => game.destroy());
    game.registerActor('Rock', class extends Entity {});
    game.sceneManager.addScene('empty', { fetch: async () => ({ ...EMPTY, world: { dimensions } }) });
    game.sceneManager.addScene('level', { fetch: async () => level });
    await game.sceneManager.switchTo('empty');
    game.lastTime = 1000;
    const frame = () => game.update(game.lastTime + 1000 / 60);
    return { game, frame };
  }

  const CRATES = {
    version: SCENE_VERSION, type: 'level', name: 'level', world: { dimensions: 3 },
    prefabs: { crate: { actor: 'Rock', physics: { bodyType: 'static' }, mesh: { color: '#ff0000' } } },
    layers: [{ name: 'main', objects: Array.from({ length: 5 }, (_, i) => (
      { id: `crate${i}`, prefab: 'crate', x: i * 2, y: 0.5, z: 0, width: 1, height: 1, depth: 1 }
    )) }]
  };

  it('3D: returns to the total it left, every visit', async () => {
    const { game, frame } = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20 }, CRATES, 3);
    const visit = async () => {
      await game.sceneManager.switchTo('level');
      frame();
      const inside = game.renderer.memory.totals();
      await game.sceneManager.switchTo('empty');
      frame();
      return inside;
    };
    frame();
    const start = game.renderer.memory.total;
    const inside = await visit();
    // What stays is the unit box every scene's boxes share, and the white vertex colours sized for it.
    const kept = game.renderer.memory.totals();
    expect(inside.buffers).toBeGreaterThan(0);
    expect(game.renderer.memory.total - start).toBeLessThan(20_000);
    for (let i = 0; i < 2; i++) {
      await visit();
      expect(game.renderer.memory.totals()).toEqual(kept);
    }
  });

  const SURFACES = {
    ...CRATES,
    prefabs: { crate: { ...CRATES.prefabs.crate, mesh: { color: '#ffffff', texture: { url: 'textures/blue.ktx2', arm: 'textures/blue-linear.ktx2' } } } }
  };
  const fixtures = { basePath: new URL('../../fixtures/', import.meta.url).href };

  it('3D: KTX2 surface textures upload block-compressed, colour in sRGB and the other maps linear', async () => {
    const { game, frame } = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20, ...fixtures }, SURFACES, 3);
    await game.sceneManager.switchTo('level');
    frame();
    const renderer = game.renderer as WebGPURenderer;
    const material = [...game.sceneManager.currentScene!.meshMaterials.values()].find((each) => each.baseColorTexture)!;
    const format = (image: unknown) => renderer.textures!.textures.get(image as WeakKey)!.format;
    expect(format(material.baseColorTexture)).toMatch(/-srgb$/);
    expect(format(material.metallicRoughnessTexture)).not.toMatch(/-srgb$/);
    const images = renderer.memory.largest(100).filter(({ label }) => label.startsWith('image'));
    expect(images.map(({ label }) => label)).toEqual([`image (${renderer.transcodeTarget}) 16x16`, `image (${renderer.transcodeTarget}) 16x16`]);
  });

  it('3D: its surface textures go with it, every visit', async () => {
    const { game, frame } = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20, ...fixtures }, SURFACES, 3);
    frame();
    const start = game.renderer.memory.totals();
    const visits: Array<Record<MemoryKind, number>> = [];
    for (let i = 0; i < 3; i++) {
      await game.sceneManager.switchTo('level');
      frame();
      expect(game.renderer.memory.totals().textures).toBeGreaterThan(start.textures);
      await game.sceneManager.switchTo('empty');
      frame();
      visits.push(game.renderer.memory.totals());
    }
    expect(visits.map(({ textures }) => textures)).toEqual([start.textures, start.textures, start.textures]);
    expect(visits[2]).toEqual(visits[0]);
  });

  it('3D: a destroyed game leaves nothing of its own on the shared device', async () => {
    const { game, frame } = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20 }, CRATES, 3);
    await game.sceneManager.switchTo('level');
    frame();
    const { memory } = game.renderer;
    expect(memory.totals().geometry).toBeGreaterThan(0);
    cleanup.pop()!();
    expect(memory.total).toBe(0);
  });
});
