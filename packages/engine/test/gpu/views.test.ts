import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { M2D } from '../../src/core/m2d.ts';
import { Entity } from '../../src/core/entity.ts';
import { initPhysics } from '../../src/core/physics/index.ts';
import { WebGPURenderer } from '../../src/core/renderers/index.ts';
import { initWebGPU } from '../../src/core/renderers/webgpu/device.ts';
import { Camera3D } from '../../src/core/camera3d.ts';
import { box, plane } from '../../src/core/renderers/geometry/primitives.ts';
import { SCENE_VERSION } from '../../src/core/sceneLoader.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';
import type { Camera } from '../../src/core/camera.ts';
import type { GameView } from '../../src/core/m2d.ts';
import type { Vector3 } from '../../src/core/math.ts';
import type { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import type { View3D } from '../../src/core/renderers/webgpuRenderer.ts';
import type { CanvasPixels } from '../../src/testing/environment.ts';
import type { Rgba } from '../helpers/pixels.ts';

/**
 * Multiple live views of one scene — the editor plan's hard requirement
 * (knowledge-base/projects/editor/editor-e0.md, E0.5). One frame, several cameras, several
 * canvases: in 3D the renderer shares the assembly, cull and shadows and
 * runs the camera passes per view; in 2D the world pass is walked once
 * more per view through its own renderer instance. The assertions are
 * about relationships — the views show *different* pictures of the *same*
 * frame — never exact pixels from a software rasterizer.
 */

/** A game on the WebGL2 backend, which is 2D. */
type Game2D = M2D & { renderer: WebGLRenderer; camera: Camera };

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function canvasInDocument(width: number, height: number) {
  const canvas = createCanvasElement(width, height);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  document.body.appendChild(canvas);
  cleanup.push(() => canvas.remove());
  return canvas;
}

const pixels = (image: CanvasPixels) => ({
  at(x: number, y: number) {
    const i = (y * image.width + x) * 4;
    return [...image.data.slice(i, i + 4)] as readonly number[] as Rgba;
  },
  width: image.width,
  height: image.height
});

describe('3D: several views of one frame', () => {
  beforeAll(() => initWebGPU());

  function make(W: number, H: number) {
    const canvas = canvasInDocument(W, H);
    const renderer = new WebGPURenderer();
    renderer.effects = { taa: false, ao: false, dof: false, motionBlur: false, autoExposure: false, bloom: false, film: false, msaa: true };
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    return renderer;
  }

  function freeCamera(width: number, height: number, position: Vector3) {
    const camera = new Camera3D(width, height, { mode: 'free', position, lookAt: { x: 0, y: 1, z: 0 } });
    camera.update(0);
    return camera;
  }

  /** A red cube at the origin on a grey floor, sun from above. */
  function frameFor(renderer: WebGPURenderer, camera: Camera3D) {
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.shadow.enabled = false;
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 30, y: 1, z: 30 }, color: [0.4, 0.4, 0.4], roughness: 0.9 });
    frame.add(box(), { position: { x: 0, y: 1, z: 0 }, scale: { x: 2, y: 2, z: 2 }, color: [0.9, 0.05, 0.05], roughness: 0.6 });
    return frame;
  }

  it('renders each view from its own camera, sharing the frame', async () => {
    const W = 96, H = 64;
    const renderer = make(W, H);
    // The primary camera looks at the cube; the side view looks away from
    // it, out across the empty floor to the sky.
    const sideCanvas = canvasInDocument(W, H);
    const side = renderer.createView(sideCanvas, freeCamera(W, H, { x: 12, y: 2, z: 0 })) as View3D & { camera: Camera3D };
    side.camera.lookAt = { x: 30, y: 2, z: 0 };
    side.camera.update(0);

    renderer.render(frameFor(renderer, freeCamera(W, H, { x: 0, y: 2, z: 7 })));

    // Both readbacks enqueued in the same task as the render: a canvas
    // texture expires when the task ends and the frame is presented.
    const [mainImage, sideImage] = await Promise.all([renderer.readPixels(), renderer.readPixels(side)]);
    const main = pixels(mainImage);
    const away = pixels(sideImage);
    const centreMain = main.at(W / 2, H / 2);
    const centreSide = away.at(W / 2, H / 2);

    // The primary sees the red cube dead centre…
    expect(centreMain[0]).toBeGreaterThan(centreMain[2] + 30);
    // …the side view, facing away, sees no red there…
    expect(centreSide[0]).toBeLessThan(centreSide[2] + 30);
    // …and both views actually drew something.
    expect(centreMain.some((c) => c > 8)).toBe(true);
    expect(centreSide.some((c) => c > 8)).toBe(true);
    // One frame was assembled for both.
    expect(renderer.stats.instances).toBe(2);
  });

  it('turns a view to face the scene and sees it', async () => {
    const W = 96, H = 64;
    const renderer = make(W, H);
    const sideCanvas = canvasInDocument(W, H);
    const side = renderer.createView(sideCanvas, freeCamera(W, H, { x: 0, y: 2, z: -7 }));

    renderer.render(frameFor(renderer, freeCamera(W, H, { x: 0, y: 2, z: 7 })));
    const seen = pixels(await renderer.readPixels(side)).at(W / 2, H / 2);
    // From the opposite side the cube is still the centre of the picture:
    // the cull kept it for this view's frustum too.
    expect(seen[0]).toBeGreaterThan(seen[2] + 30);
  });

  it('removes a view and keeps rendering', async () => {
    const W = 64, H = 48;
    const renderer = make(W, H);
    const side = renderer.createView(canvasInDocument(W, H), freeCamera(W, H, { x: 0, y: 2, z: -7 }));
    renderer.render(frameFor(renderer, freeCamera(W, H, { x: 0, y: 2, z: 7 })));
    renderer.removeView(side);
    renderer.render(frameFor(renderer, freeCamera(W, H, { x: 0, y: 2, z: 7 })));
    const centre = pixels(await renderer.readPixels()).at(W / 2, H / 2);
    expect(centre[0]).toBeGreaterThan(centre[2] + 30);
    expect(renderer.views.length).toBe(1);
  });
});

describe('2D: several views of one scene', () => {
  class Block extends Entity {
    override name = 'Block';

    override draw() {
      const { x, y } = this.renderPosition;
      this.game.renderer.drawRect({
        x: x - this.size.x / 2, y: y - this.size.y / 2,
        width: this.size.x, height: this.size.y, fillStyle: '#ff6600'
      });
    }
  }

  const LEVEL = {
    version: SCENE_VERSION, type: 'level', name: 'room',
    world: { gravity: { x: 0, y: 0 } },
    prefabs: { block: { actor: 'Block', physics: { bodyType: 'static' } } },
    layers: [{ name: 'main', objects: [
      { id: 'block-1', prefab: 'block', x: 320, y: 180, width: 100, height: 100 }
    ] }]
  };

  it('draws the same scene through each view camera', async () => {
    await initPhysics();
    const canvas = canvasInDocument(320, 180);
    const game = new M2D(canvas, {
      width: 320, height: 180, performanceStats: false, editMode: true
    }) as Game2D;
    cleanup.push(() => game.destroy());
    game.registerActor('Block', Block);
    game.sceneManager.addScene('room', { fetch: async () => LEVEL });
    await game.sceneManager.switchTo('room');

    const sideCanvas = canvasInDocument(320, 180);
    const view = game.addView(sideCanvas) as Extract<GameView, { dimensions: 2 }>;

    // Main camera on the block; the side camera far away in empty space.
    game.camera.x = 320; game.camera.y = 180;
    view.camera.x = 2000; view.camera.y = 2000;
    const scene = game.sceneManager.getCurrentScene()!;
    game.renderer.clear('#000');
    game.drawWorld(scene, 0);

    const at = (image: CanvasPixels, x: number, y: number) => pixels(image).at(x, y);
    const mainCentre = at(readWebGLPixels(canvas), 160, 90);
    let sideCentre = at(readWebGLPixels(sideCanvas), 160, 90);
    expect(mainCentre[0]).toBeGreaterThan(180);           // #ff6600 on the main canvas
    expect(sideCentre[0]).toBeLessThan(40);               // empty space on the side one

    // Swing the side camera onto the block: now both see it.
    view.camera.x = 320; view.camera.y = 180;
    game.drawWorld(scene, 0);
    sideCentre = at(readWebGLPixels(sideCanvas), 160, 90);
    expect(sideCentre[0]).toBeGreaterThan(180);

    // The swap restored the game's own renderer and camera.
    expect(game.camera.x).toBe(320);
    expect(game.renderer.canvas).toBe(canvas);

    game.removeView(view);
    expect(game.views.length).toBe(0);
  });
});
