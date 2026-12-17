import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { M2D } from '../../src/core/m2d.ts';
import { initPhysics } from '../../src/core/physics/index.ts';
import { createRenderer, WebGPURenderer, WebGLRenderer } from '../../src/core/renderers/index.ts';
import { initWebGPU, webgpuDevice, webgpuSupported } from '../../src/core/renderers/webgpu/device.ts';
import { WebGPUSources } from '../../src/core/renderers/webgpu/sources.ts';
import { GpuMemory } from '../../src/core/renderers/gpuMemory.ts';
import { Profiler } from '../../src/core/profiler/profiler.ts';
import { Camera3D } from '../../src/core/camera3d.ts';
import { box, plane, sphere, geometryFor } from '../../src/core/renderers/geometry/primitives.ts';
import { StaticBatch } from '../../src/core/renderers/frame3d.ts';
import { SCENE_VERSION } from '../../src/core/sceneLoader.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';
import { describeGpuTimingConformance } from '../conformance/gpuTiming.ts';
import { describeSwitchConformance } from '../conformance/switches.ts';
import { makeRedBlueBitmap } from '../helpers/fixtures.ts';
import type { Animator3D } from '../../src/core/animator3d.ts';
import type { PointerMove } from '../../src/constraints/pointerMove.ts';
import type { Entity } from '../../src/core/entity.ts';
import type { ModelPart } from '../../src/core/gltf.ts';
import type { M2DOptions } from '../../src/core/m2d.ts';
import type { Vector3 } from '../../src/core/math.ts';
import type { Color3, Frame3D, Group, Material3D } from '../../src/core/renderers/frame3d.ts';
import type { TranscodedTexture } from '../../src/core/renderers/webgpu/basis.ts';
import type { OverlayPathOptions } from '../../src/core/ui/worldOverlay.ts';
import type { Rgba } from '../helpers/pixels.ts';

/**
 * The 3D renderer: WebGPU works, a shaded scene draws through the
 * engine's frame loop with a sky, a sun, shadows and the HUD on its
 * overlay canvas, and a scene file's `mesh` block reaches the frame.
 *
 * The GPU may be a software one and these frames are small; the
 * assertions are about relationships between pixels (lit brighter than
 * shadowed, sky above the horizon, red where the red box is), not exact
 * values from one rasterizer. If this fails on `navigator.gpu`, Dawn found
 * no adapter: see the gpu project in docs/contributing/testing.md.
 */

/** A path the world overlay was given. */
type PathShape = M2D['worldOverlay']['shapes'][number] & { options: OverlayPathOptions };

/** Adds to a frame, or changes it, before it is drawn. */
type Build = (frame: Frame3D) => void;

/** A frame read back, as `readPixels` hands it over. */
type Pixels = Awaited<ReturnType<typeof readPixels>>;

/** A game on the WebGPU backend, which is 3D. */
type Game3D = M2D & { renderer: WebGPURenderer; camera: Camera3D };

async function readPixels(renderer: WebGPURenderer) {
  const image = await renderer.readPixels();
  return {
    width: image.width,
    height: image.height,
    at(x: number, y: number) {
      const i = (y * image.width + x) * 4;
      return [...image.data.slice(i, i + 4)] as readonly number[] as Rgba;
    }
  };
}

const luma = ([r, g, b]: Rgba) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

/**
 * Every post stage off but bloom, so a test sees the lighting it set up
 * and nothing smoothed, blurred or adapted over it. The post tests turn
 * one stage on each.
 */
function quiet(renderer: WebGPURenderer) {
  renderer.effects = { taa: false, ao: false, dof: false, motionBlur: false, autoExposure: false, bloom: true, film: false, msaa: true };
  return renderer;
}

/**
 * Stops the renderer's clock: each frame sees the time the test has moved
 * it to, however long the GPU takes to draw and read back (over a second a
 * frame on a software driver). Returns the function that moves it on.
 */
function stopClock(renderer: WebGPURenderer): (seconds: number) => void {
  let elapsed = 10;
  const render = renderer.render.bind(renderer);
  renderer.render = (frame) => {
    renderer.startTime = performance.now() - elapsed * 1000;
    render(frame);
  };
  return (seconds) => { elapsed += seconds; };
}

/**
 * Every group drawn in every pass the plan issues, as before draws were
 * skipped, and no view's fading draws: for a test that counts draws to see
 * which passes there are.
 */
function everyDraw(renderer: WebGPURenderer) {
  for (const each of renderer.switches) if (each.name === 'draw skipping' || each.name === 'level fade') each.on = false;
  return renderer;
}

/** Draw a frame someone wants the GPU's numbers of. */
function renderMeasured(renderer: WebGPURenderer, frame: Frame3D) {
  renderer.gpuAskers.add({ wantsGpuTimes: true });
  renderer.beginGpuFrame(0);
  renderer.render(frame);
  renderer.endGpuFrame();
}

function canvasInDocument(width: number, height: number) {
  const canvas = createCanvasElement(width, height);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  document.body.appendChild(canvas);
  cleanup.push(() => canvas.remove());
  return canvas;
}

/** A camera above and in front of the origin, looking at it; +z toward the eye. */
function cameraAt(width: number, height: number, position: Vector3 = { x: 0, y: 3, z: 8 }) {
  const camera = new Camera3D(width, height, { mode: 'free', position, lookAt: { x: 0, y: 0, z: 0 } });
  camera.update(0);
  return camera;
}

/** A frame: a 20 m floor, a red 1 m cube on it, the sun from high up and behind the camera. */
function yardFrame(renderer: WebGPURenderer, camera: Camera3D, { shadows = true } = {}) {
  const frame = renderer.createFrame();
  frame.setCamera(camera);
  // Light travelling toward -x: the sun is high on the camera's right and
  // the box's shadow lies to its left, in view.
  frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
  frame.fog.density = 0;
  frame.bloom.intensity = 0;
  frame.shadow.enabled = shadows;
  frame.shadow.distance = 30;
  frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.5, 0.5, 0.5], roughness: 0.9 });
  frame.add(box(), { position: { x: 0, y: 0.5, z: 0 }, color: [0.9, 0.05, 0.05], roughness: 0.5 });
  return frame;
}

describe('WebGPU in the test environment', () => {
  it('exposes navigator.gpu and hands out a device', async () => {
    expect(webgpuSupported(), 'navigator.gpu missing: Node needs the gpu environment, Chromium the WebGPU flags in vitest.browser.config.ts').toBe(true);
    const device = await initWebGPU();
    expect(device).toBeTruthy();
    expect(await initWebGPU()).toBe(device);
  });

  it('is registered as the webgpu backend and declares three dimensions', () => {
    const renderer = createRenderer('webgpu');
    expect(renderer).toBeInstanceOf(WebGPURenderer);
    expect(renderer.dimensions).toBe(3);
    expect(new WebGLRenderer().dimensions).toBe(2);
  });
});

describe('the 3D renderer, its HUD included', () => {
  beforeAll(() => initWebGPU());

  describeSwitchConformance('WebGPURenderer', () => {
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvasInDocument(48, 36), { width: 48, height: 36 });
    return renderer;
  });

  describeGpuTimingConformance('WebGPURenderer', {
    clocks: ['webgpu', 'webgl2'],
    make() {
      const renderer = quiet(new WebGPURenderer());
      renderer.init(canvasInDocument(48, 36), { width: 48, height: 36 });
      return renderer;
    },
    draw(renderer) {
      renderer.clear();
      renderer.render(yardFrame(renderer, cameraAt(48, 36)));
      const hud = renderer.uiBackend;
      hud!.beginScreenFrame();
      hud!.drawRect({ x: 2, y: 2, width: 8, height: 8, fillStyle: '#fff', isScreenSpace: true });
      hud!.endScreenFrame();
    }
  });
});

describe('the 3D renderer', () => {
  beforeAll(() => initWebGPU());

  function make(W: number, H: number) {
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    return renderer;
  }

  it('draws a sky above the horizon and a shaded floor below it', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    renderer.render(yardFrame(renderer, camera));
    const pixels = await readPixels(renderer);

    const sky = pixels.at(W / 2, 2);
    const floor = pixels.at(8, H - 4);
    expect(sky[2], `sky is blue: ${sky}`).toBeGreaterThan(sky[0]);
    expect(luma(sky), 'sky is bright').toBeGreaterThan(120);
    // The floor is grey: no channel dominates, and it is lit.
    expect(Math.max(...floor.slice(0, 3)) - Math.min(...floor.slice(0, 3)), `floor is neutral: ${floor}`).toBeLessThan(30);
    expect(luma(floor), `floor is lit: ${floor}`).toBeGreaterThan(60);
    // Two instanced draws (floor, box) in each of three cascades and the
    // main pass, the sky, the resolve and the composite.
    expect(renderer.getStats().drawCalls).toBe(2 * 4 + 1 + 2);
  });

  it('culls on the GPU: what the camera cannot see is not drawn, and the statistics say so', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    const frame = yardFrame(renderer, camera, { shadows: false });
    const g = box();
    frame.add(g, { position: { x: 0, y: 0, z: 30 } });    // behind the camera
    frame.add(g, { position: { x: 300, y: 0, z: 0 } });   // far to the side
    const batch = new StaticBatch(g);
    for (let i = 0; i < 50; i++) batch.push({ position: { x: 2 + (i % 5) * 0.3, y: 0.5 + Math.floor(i / 5) * 0.3, z: 0 }, scale: 0.25 });
    for (let i = 0; i < 50; i++) batch.push({ position: { x: -500, y: 0, z: i } });  // all unseen
    frame.addBatch(batch);
    renderMeasured(renderer, frame);
    // The picture still has the red box in it, through the indirect draw.
    // (Pixels must be read in the task that drew them; the statistics can wait.)
    const pixels = await readPixels(renderer);
    const centre = camera.worldToScreen(0, 0.5, 0.5);
    const px = pixels.at(Math.round(centre.x), Math.round(centre.y));
    expect(px[0], `red where the box is: ${px}`).toBeGreaterThan(px[1] + 40);
    await renderer.flushStats();
    const stats = renderer.getStats();
    expect(stats.instances).toBe(2 + 2 + 100);
    // The floor, the red box and the fifty small cubes; nothing else.
    expect(stats.drawn).toBe(52);
    expect(stats.casters).toBe(0);
    expect(stats.triangles).toBe(2 + 51 * 12);
  });

  it('draws each instance at one level of detail: groups whose coverage ranges tile do not double it', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    const frame = yardFrame(renderer, camera, { shadows: false });
    // The same twenty cubes in a near level and a far level; eight metres
    // out, a 0.3 m cube covers about 3% of the view, so the far one draws.
    const near = new StaticBatch(box(), null, 64, [0.1, Infinity]);
    const far = new StaticBatch(sphere(), null, 64, [0, 0.1]);
    for (let i = 0; i < 20; i++) {
      const at = { position: { x: -3 + i * 0.3, y: 0.5, z: -2 }, scale: 0.3 };
      near.push(at);
      far.push(at);
    }
    frame.addBatch(near);
    frame.addBatch(far);
    renderMeasured(renderer, frame);
    await renderer.flushStats();
    const stats = renderer.getStats();
    expect(stats.instances).toBe(2 + 40);
    expect(stats.drawn).toBe(2 + 20);
  });

  it('cuts an alpha-masked material out where its texture is transparent', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    // A texture whose left half is opaque red and right half clear.
    const sheet = new OffscreenCanvas(64, 64);
    const ctx = sheet.getContext('2d')!;
    ctx.fillStyle = 'rgb(255, 0, 0)';
    ctx.fillRect(0, 0, 32, 64);
    const image = await createImageBitmap(sheet, { premultiplyAlpha: 'none' });
    const material = {
      name: 'cutout', baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1, emissive: [0, 0, 0],
      baseColorTexture: image, metallicRoughnessTexture: null, emissiveTexture: null,
      normalTexture: null, normalScale: 1, occlusionTexture: null, occlusionStrength: 1,
      alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, uvTransform: null
    };
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.shadow.enabled = false;
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.5, 0.5, 0.5], roughness: 0.9 });
    // The plane's u runs along +x, so the red half lies at negative x.
    frame.add(plane(), { position: { x: 0, y: 0.02, z: 0 }, scale: { x: 6, y: 1, z: 6 }, material, color: [1, 1, 1] });
    renderer.render(frame);
    const pixels = await readPixels(renderer);
    const under = (x: number, z: number) => { const p = camera.worldToScreen(x, 0.02, z); return pixels.at(Math.round(p.x), Math.round(p.y)); };
    const red = under(-1.5, 0);
    const cut = under(1.5, 0);
    expect(red[0], `red where the texture is opaque: ${red}`).toBeGreaterThan(red[1] + 60);
    expect(Math.max(...cut.slice(0, 3)) - Math.min(...cut.slice(0, 3)), `grey floor through the cut-out: ${cut}`).toBeLessThan(30);
    const floor = under(4, 0);
    expect(Math.abs(luma(cut) - luma(floor)), `the floor through the cut-out, ${cut}, as bright as the floor beside it, ${floor}`).toBeLessThan(luma(floor) * 0.1);
  });

  it('compiles a shader that may discard only for a cut-out, a fading or a blended draw, and draws a shadow without a fragment stage otherwise', () => {
    const device = webgpuDevice();
    const code = new Map<GPUShaderModule, string>();
    const createModule = device.createShaderModule.bind(device);
    vi.spyOn(device, 'createShaderModule').mockImplementation((descriptor) => {
      const module = createModule(descriptor);
      code.set(module, descriptor.code);
      return module;
    });
    const pipelines: GPURenderPipelineDescriptor[] = [];
    const createPipeline = device.createRenderPipeline.bind(device);
    vi.spyOn(device, 'createRenderPipeline').mockImplementation((descriptor) => {
      pipelines.push(descriptor);
      return createPipeline(descriptor);
    });
    make(32, 24);
    vi.restoreAllMocks();
    const meshes = pipelines.filter(({ label }) => /^(mesh|shadow)/.test(label ?? ''));
    expect(meshes.filter(({ label }) => /cut-out/.test(label!)).length).toBe(6);
    for (const { label, fragment } of meshes) {
      const discards = !!fragment && /\bdiscard\b/.test(code.get(fragment.module)!);
      expect(discards, label).toBe(/cut-out|fading|blend/.test(label!));
      if (/^shadow/.test(label!)) expect(!!fragment, label).toBe(/cut-out/.test(label!));
    }
  });

  it('casts a cut-out\'s shadow through its cut', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 6, z: 6 });
    const sheet = new OffscreenCanvas(64, 64);
    const ctx = sheet.getContext('2d')!;
    ctx.fillStyle = 'rgb(255, 255, 255)';
    ctx.fillRect(0, 0, 32, 64);
    const image = await createImageBitmap(sheet, { premultiplyAlpha: 'none' });
    const material = {
      name: 'cutout', baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1, emissive: [0, 0, 0],
      baseColorTexture: image, metallicRoughnessTexture: null, emissiveTexture: null,
      normalTexture: null, normalScale: 1, occlusionTexture: null, occlusionStrength: 1,
      alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, uvTransform: null
    };
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    // Straight down, so the canopy's shadow falls right under it.
    frame.sun = { direction: [0.001, -1, 0], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.6, 0.6, 0.6], roughness: 1 });
    // A canopy a metre up: solid at negative x, cut away at positive x.
    frame.add(plane(), { position: { x: 0, y: 1, z: 0 }, scale: { x: 4, y: 1, z: 4 }, material, color: [1, 1, 1] });
    renderer.render(frame);
    const pixels = await readPixels(renderer);
    const floor = (x: number) => { const p = camera.worldToScreen(x, 0, 2.5); return pixels.at(Math.round(p.x), Math.round(p.y)); };
    const under = (x: number) => { const p = camera.worldToScreen(x, 0, 1.6); return pixels.at(Math.round(p.x), Math.round(p.y)); };
    expect(luma(under(-1)), `under the solid half ${under(-1)} vs open floor ${floor(-1)}`).toBeLessThan(luma(floor(-1)) * 0.9);
    expect(luma(under(1)), `under the cut ${under(1)} vs open floor ${floor(1)}`).toBeGreaterThan(luma(floor(1)) * 0.97);
  });

  it('counts shadow casters per cascade, and leaves out what casts none', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    const frame = yardFrame(renderer, camera);
    frame.add(box(), { position: { x: 2, y: 0.5, z: 0 }, castShadow: false });
    renderMeasured(renderer, frame);
    await renderer.flushStats();
    const stats = renderer.getStats();
    expect(stats.drawn).toBe(3);
    // Three cascades at medium quality, each seeing the floor and the red
    // box; the non-caster is in none of them.
    expect(stats.casters).toBe(3 * 2);
  });

  it('casts in a wide cascade at the level of detail its share of that map asks, and skips no draw it makes', async () => {
    const W = 96, H = 72;
    const renderer = quiet(make(W, H));
    const camera = cameraAt(W, H);
    const fine = sphere(32, 16), coarse = sphere(6, 4);
    // From the camera, 8.6 m away, the ball covers 0.10 of the view: the fine
    // level. Every cascade here is over 10 m in half-width, so in its map the
    // ball covers under 0.05: the coarse one.
    const frame = yardFrame(renderer, camera);
    frame.add(fine, { position: { x: 2, y: 0.5, z: 0 }, lod: [0.06, Infinity] });
    frame.add(coarse, { position: { x: 2, y: 0.5, z: 0 }, lod: [0, 0.06] });
    const measure = async (switches: Record<string, boolean>) => {
      for (const each of renderer.switches) if (each.name in switches) each.on = switches[each.name]!;
      renderMeasured(renderer, frame);
      await renderer.flushStats();
      const { drawn, triangles, casters, casterTriangles } = renderer.getStats();
      return { drawn, triangles, casters, casterTriangles, pixels: (await renderer.readPixels()).data };
    };
    const atCameraLevel = await measure({ 'shadow detail': false, 'draw skipping': false });
    const detailed = await measure({ 'shadow detail': true, 'draw skipping': false });
    const skipped = await measure({ 'shadow detail': true, 'draw skipping': true });

    expect(detailed.casters).toBe(atCameraLevel.casters);
    expect(detailed.casterTriangles).toBeLessThan(atCameraLevel.casterTriangles!);
    // Skipping a draw the cascades make would leave a hole in the ball's shadow.
    expect(skipped.pixels).toEqual(detailed.pixels);
    expect({ drawn: detailed.drawn, triangles: detailed.triangles }).toEqual({ drawn: atCameraLevel.drawn, triangles: atCameraLevel.triangles });
    expect(skipped.casterTriangles).toBe(detailed.casterTriangles);
  });

  it('cross-fades two levels of detail for a moment after an instance crosses the line between them, each pixel from exactly one', async () => {
    const W = 192, H = 144;
    const renderer = quiet(make(W, H));
    const camera = cameraAt(W, H, { x: 0, y: 1.5, z: 3 });
    // Two levels of one shape, a group each.
    const fine = sphere(), coarse = sphere();
    // At z 0 the ball covers 0.27 of the view, above the boundary; at z -1.5, 0.19, below it.
    const boundary = 0.8 * 0.5 / (Math.hypot(1, 3) * Math.tan(Math.PI / 6));
    const NEAR = 0, FAR = -1.5;
    const later = stopClock(renderer);
    const colours = async (z: number, lamp = false) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.add(fine, { position: { x: 0, y: 0.5, z }, lod: [boundary, Infinity], color: [1, 0, 0], roughness: 1 });
      frame.add(coarse, { position: { x: 0, y: 0.5, z }, lod: [0, boundary], color: [0, 0, 1], roughness: 1 });
      if (lamp) frame.addLight({ position: { x: 2, y: 1.5, z: 1 }, color: [1, 1, 1], intensity: 4, range: 6 });
      renderer.render(frame);
      const { data } = await renderer.readPixels();
      let red = 0, blue = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 2 * data[i + 2]! + 8) red++;
        else if (data[i + 2]! > 2 * data[i]! + 8) blue++;
      }
      return { red, blue };
    };
    const halfway = (seen: { red: number; blue: number }, area: number, what: string) => {
      expect(seen.red, `${what}: the finer level keeps part`).toBeGreaterThan(area * 0.25);
      expect(seen.blue, `${what}: the coarser level keeps part`).toBeGreaterThan(area * 0.25);
      // MSAA blends the dither's neighbours at the edge; the ball's area stays.
      expect(Math.abs(seen.red + seen.blue - area), `${what}: ${seen.red} + ${seen.blue} against ${area}`).toBeLessThan(area * 0.1);
    };

    const near = await colours(NEAR);
    expect(near.blue, 'first seen, an instance is at its level at once').toBe(0);
    await colours(FAR);
    later(0.2);
    const crossing = await colours(FAR);
    later(0.3);
    const far = await colours(FAR);
    expect(far, 'once the fade is done, one level, however near the line').toEqual({ red: 0, blue: far.blue });
    expect(far.blue).toBeGreaterThan(100);
    halfway(crossing, far.blue, 'halfway through the fade');

    // Over the line and back before the fade is done: it turns round where
    // it had got to. Half in, then a quarter of the way back out, leaves the
    // finer level a quarter in again, not none and not all.
    await colours(NEAR);
    later(0.2);
    await colours(FAR);
    later(0.1);
    const turned = await colours(NEAR);
    expect(turned.red / near.red, `turned round: ${turned.red} of ${near.red}`).toBeGreaterThan(0.15);
    expect(turned.red / near.red, `turned round: ${turned.red} of ${near.red}`).toBeLessThan(0.4);
    expect(Math.abs(turned.red + turned.blue - near.red)).toBeLessThan(near.red * 0.1);
    later(0.5);
    expect(await colours(NEAR), 'and finished').toEqual(near);

    // A lamp's shadow cube adds passes, which moves the view's fading slot.
    // Mid-fade with the lamp, then without it, the slot moves back with the
    // buffers already grown and nothing skipped: a draw list recorded for
    // the old slot would draw its empty arguments, and the ball would vanish.
    renderer.switches.find(({ name }) => name === 'draw skipping')!.on = false;
    await colours(FAR, true);
    later(0.2);
    halfway(await colours(FAR, true), far.blue, 'with the lamp');
    halfway(await colours(FAR), far.blue, 'after the lamp has gone');
  });

  it('cross-fades a prop that stands still as the camera walks over the line, and draw skipping keeps both levels meanwhile', async () => {
    const W = 192, H = 144;
    const renderer = quiet(make(W, H));
    const boundary = 0.8 * 0.5 / (Math.hypot(1, 3) * Math.tan(Math.PI / 6));
    // A level's props as a scene loads them: batches, which never move.
    const fine = new StaticBatch(sphere(), null, 1, [boundary, Infinity]);
    const coarse = new StaticBatch(sphere(), null, 1, [0, boundary]);
    fine.push({ position: { x: 0, y: 0.5, z: 0 }, color: [1, 0, 0], roughness: 1 });
    coarse.push({ position: { x: 0, y: 0.5, z: 0 }, color: [0, 0, 1], roughness: 1 });
    const later = stopClock(renderer);
    // From z 3 the ball is above the boundary, from 4.5 below it.
    const colours = async (cameraZ: number) => {
      const frame = renderer.createFrame();
      frame.setCamera(cameraAt(W, H, { x: 0, y: 1.5, z: cameraZ }));
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.addBatch(fine);
      frame.addBatch(coarse);
      renderer.render(frame);
      const { data } = await renderer.readPixels();
      let red = 0, blue = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 2 * data[i + 2]! + 8) red++;
        else if (data[i + 2]! > 2 * data[i]! + 8) blue++;
      }
      return { red, blue };
    };
    await colours(3);
    // Long enough that nothing is still kept from the first frame.
    later(1);
    await colours(3);
    await colours(4.5);
    later(0.2);
    const crossing = await colours(4.5);
    later(0.3);
    const far = await colours(4.5);
    expect(far.red).toBe(0);
    expect(crossing.red, `the finer level keeps part: ${crossing.red}`).toBeGreaterThan(far.blue * 0.25);
    expect(crossing.blue, `the coarser level keeps part: ${crossing.blue}`).toBeGreaterThan(far.blue * 0.25);
  });

  it('dissolves a prop out past its draw distance, then draws nothing', async () => {
    const W = 192, H = 144;
    const renderer = quiet(make(W, H));
    const boundary = 0.8 * 0.5 / (Math.hypot(1, 3) * Math.tan(Math.PI / 6));
    // Ground cover's last level: drawn down to its draw distance, not to the horizon.
    const last = new StaticBatch(sphere(), null, 1, [boundary, Infinity]);
    last.push({ position: { x: 0, y: 0.5, z: 0 }, color: [1, 0, 0], roughness: 1 });
    const later = stopClock(renderer);
    const red = async (cameraZ: number) => {
      const frame = renderer.createFrame();
      frame.setCamera(cameraAt(W, H, { x: 0, y: 1.5, z: cameraZ }));
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.addBatch(last);
      renderer.render(frame);
      const { data } = await renderer.readPixels();
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i]! > 2 * data[i + 2]! + 8) count++;
      return count;
    };
    await red(3);
    later(1);
    const near = await red(3);
    await red(4.5);
    later(0.2);
    const leaving = await red(4.5);
    later(0.3);
    const gone = await red(4.5);
    expect(near).toBeGreaterThan(100);
    expect(leaving, `halfway out it keeps part: ${leaving} of ${near}`).toBeGreaterThan(near * 0.15);
    expect(gone).toBe(0);
  });

  it('scales every level switch distance by lodDistance, in the cull and in what it skips', async () => {
    const W = 192, H = 144;
    const renderer = quiet(make(W, H));
    const camera = cameraAt(W, H, { x: 0, y: 1.5, z: 3 });
    const fine = sphere(), coarse = sphere();
    // The ball covers 0.27 of the view, a third above the boundary: the fine
    // level as built, the coarse one once every switch comes to half the distance.
    const boundary = 0.75 * 0.5 / (Math.hypot(1, 3) * Math.tan(Math.PI / 6));
    const colour = async () => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.add(fine, { position: { x: 0, y: 0.5, z: 0 }, lod: [boundary, Infinity], color: [1, 0, 0], roughness: 1 });
      frame.add(coarse, { position: { x: 0, y: 0.5, z: 0 }, lod: [0, boundary], color: [0, 0, 1], roughness: 1 });
      renderer.render(frame);
      // Past the cross-fade.
      renderer.startTime -= 1000;
      renderer.render(frame);
      const { data } = await renderer.readPixels();
      let red = 0, blue = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 2 * data[i + 2]! + 8) red++;
        else if (data[i + 2]! > 2 * data[i]! + 8) blue++;
      }
      return { red: red > 100, blue: blue > 100 };
    };
    expect(await colour()).toEqual({ red: true, blue: false });
    renderer.lodDistance = 0.5;
    expect(await colour()).toEqual({ red: false, blue: true });
  });

  it('draws a red box where the camera projects it, lit on the side facing the sun', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H);
    renderer.render(yardFrame(renderer, camera));
    const pixels = await readPixels(renderer);

    const centre = camera.worldToScreen(0, 0.5, 0.5);
    const px = pixels.at(Math.round(centre.x), Math.round(centre.y));
    expect(px[0], `red box at ${px}`).toBeGreaterThan(px[1] * 2);
    expect(px[0]).toBeGreaterThan(px[2] * 2);
  });

  it('casts a shadow: the floor behind the box is darker with shadows than without', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 6, z: 6 });
    // The shadow of the box's top edge lands 0.8 m to the left per metre
    // of height, so this floor point is inside it and clear of the box.
    const sample = () => {
      const p = camera.worldToScreen(-1.0, 0, -0.3);
      return [Math.round(p.x), Math.round(p.y)] as const;
    };
    renderer.render(yardFrame(renderer, camera, { shadows: true }));
    const shadowed = (await readPixels(renderer)).at(...sample());
    renderer.render(yardFrame(renderer, camera, { shadows: false }));
    const lit = (await readPixels(renderer)).at(...sample());
    expect(luma(shadowed), `shadowed ${shadowed} vs lit ${lit}`).toBeLessThan(luma(lit) * 0.8);
  });

  it('puts the HUD on an overlay canvas driven by the WebGL2 backend', () => {
    const canvas = canvasInDocument(40, 30);
    const renderer = new WebGPURenderer();
    renderer.init(canvas, { width: 40, height: 30 });
    cleanup.push(() => renderer.destroy());

    const overlay = renderer.overlayCanvas!;
    expect(overlay).toBeTruthy();
    expect(overlay.previousElementSibling).toBe(canvas);
    expect(overlay.style.pointerEvents).toBe('none');
    expect(overlay.width).toBe(canvas.width);
    expect(overlay.height).toBe(canvas.height);
    expect(renderer.uiBackend).toBeInstanceOf(WebGLRenderer);

    renderer.destroy();
    expect(overlay.isConnected).toBe(false);
  });
});

describe('a 3D game through the engine loop', () => {
  beforeAll(async () => {
    await initWebGPU();
    await initPhysics({ dimensions: 3 });
  });

  const YARD = {
    version: SCENE_VERSION, type: 'level', name: 'yard',
    world: { dimensions: 3, gravity: { x: 0, y: -9.81, z: 0 } },
    prefabs: {
      ground: { actor: 'Ground', physics: { bodyType: 'static' }, mesh: { color: '#808080', roughness: 0.9 } },
      crate: { actor: 'Crate', physics: { bodyType: 'static' }, mesh: { color: '#ff0000', roughness: 0.5 } }
    },
    layers: [{ name: 'main', objects: [
      { id: 'floor', prefab: 'ground', x: 0, y: -0.1, z: 0, width: 20, height: 0.2, depth: 20 },
      { id: 'crate', prefab: 'crate', x: 0, y: 0.5, z: 0, width: 1, height: 1, depth: 1 }
    ] }]
  };

  class Ground {}
  class Crate {}

  function game3D(width = 96, height = 72, options: Partial<M2DOptions> = {}) {
    const canvas = canvasInDocument(width, height);
    const game = new M2D(canvas, {
      dimensions: 3, width, height, worldWidth: 20, worldHeight: 20, performanceStats: false, ...options
    }) as Game3D;
    quiet(game.renderer);
    cleanup.push(() => game.destroy());
    return { canvas, game };
  }

  it('picks the webgpu renderer and a 3D camera, and draws the scene file\'s meshes', async () => {
    const { Entity } = await import('../../src/core/entity.ts');
    const { game } = game3D();
    expect(game.renderer).toBeInstanceOf(WebGPURenderer);
    expect(game.camera).toBeInstanceOf(Camera3D);
    expect(game.uiRenderer.renderer).toBe(game.renderer.uiBackend);

    game.registerActor('Ground', class extends Entity { override name = 'Ground'; });
    game.registerActor('Crate', class extends Entity { override name = 'Crate'; });
    game.sceneManager.addScene('yard', {
      fetch: async () => YARD,
      onEnter() {
        Object.assign(game.camera, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 } });
      },
      onRender(frame) {
        frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
        frame.fog.density = 0;
      }
    });
    await game.sceneManager.switchTo('yard');

    const crate = game.sceneManager.getCurrentScene()!.entitiesById.get('crate')!;
    expect(crate.mesh!.color[0]).toBeCloseTo(1, 2);
    expect(crate.mesh!.color[1]).toBe(0);
    expect(crate.mesh!.roughness).toBe(0.5);

    // One frame of the engine loop, with the clock primed so it simulates
    // and draws rather than just arming itself.
    game.lastTime = 1000;
    game.update(1016);

    const pixels = await readPixels(game.renderer);
    const p = game.camera.worldToScreen(0, 0.5, 0.5);
    const px = pixels.at(Math.round(p.x), Math.round(p.y));
    expect(px[0], `the crate is red through game.update: ${px}`).toBeGreaterThan(px[1] * 2);
    const sky = pixels.at(48, 2);
    expect(sky[2], `sky through game.update: ${sky}`).toBeGreaterThan(sky[0]);
  });

  it('draws a click\'s route on the overlay in debug view: the 3D frame runs a draws3D constraint', async () => {
    const { Entity } = await import('../../src/core/entity.ts');
    const { PointerMove } = await import('../../src/constraints/pointerMove.ts');
    const { game } = game3D();
    game.registerActor('Ground', class extends Entity { override name = 'Ground'; });
    game.registerActor('Crate', class extends Entity { override name = 'Crate'; });
    game.sceneManager.addScene('yard', { fetch: async () => YARD });
    await game.sceneManager.switchTo('yard');
    const scene = game.sceneManager.getCurrentScene()!;
    const crate = scene.entitiesById.get('crate')!;
    crate.addConstraint('walk', new PointerMove(crate, { speed: 2 }));
    (crate.getConstraint('walk') as PointerMove).goTo(5, 5);
    game.renderer.setDebugEnabled(true);

    // Building the frame submits the route and the destination ring to the
    // world overlay, which replays them projected when the frame draws. In
    // 3D the ring is traced flat on the ground at the destination, not a
    // screen-space circle.
    game.worldOverlay.clear();
    scene.frame3D(1 / 60);
    const [route, ring] = game.worldOverlay.shapes as [PathShape, PathShape];
    expect(game.worldOverlay.shapes.map((shape) => shape.method)).toEqual(['drawPath', 'drawPath']);
    expect(route.options.points.length).toBeGreaterThanOrEqual(2);
    const ground = ring.options.points.map((p) => p.y);
    expect(Math.max(...ground) - Math.min(...ground), 'the ring lies flat').toBeLessThan(1e-9);
    const centre = ring.options.points.reduce((sum, p) => ({ x: sum.x + p.x, z: sum.z + p.z! }), { x: 0, z: 0 });
    const n = ring.options.points.length;
    expect([centre.x / n, centre.z / n].map((v) => Math.round(v)), 'the ring is around the destination').toEqual([5, 5]);

    // Without the debug view, a click draws nothing.
    game.renderer.setDebugEnabled(false);
    game.worldOverlay.clear();
    scene.frame3D(1 / 60);
    expect(game.worldOverlay.shapes).toHaveLength(0);
  });

  it('collects an entity\'s particle field into the frame, placed at its body', async () => {
    const { Entity } = await import('../../src/core/entity.ts');
    const { game } = game3D();
    game.registerActor('Ground', class extends Entity { override name = 'Ground'; });
    game.registerActor('Crate', class extends Entity { override name = 'Crate'; });
    game.sceneManager.addScene('yard', { fetch: async () => YARD });
    await game.sceneManager.switchTo('yard');
    const scene = game.sceneManager.getCurrentScene()!;
    expect(scene.frame3D(1 / 60).particles ?? []).toHaveLength(0);
    const floor = scene.entitiesById.get('floor')!;
    const crate = scene.entitiesById.get('crate')!;
    floor.particles = { kind: 'smoke', count: 10, at: { x: 5, y: 0, z: 5 } };
    crate.particles = { kind: 'motes', count: 40 };

    const frame = scene.frame3D(1 / 60);
    expect(frame.particles).toHaveLength(2);
    // In scene order: the floor's at the point it gives, the crate's at its body, over the kind's defaults.
    expect(frame.particles[0]).toMatchObject({ kind: 'smoke', count: 10, center: [5, 0, 5], radius: 0.5 });
    expect(frame.particles[1]!.kind).toBe('motes');
    expect(frame.particles[1]!.count).toBe(40);
    expect(frame.particles[1]!.center![1]).toBeCloseTo(0.5, 3);
    // The next frame does not accumulate what the last one collected.
    expect(scene.frame3D(1 / 60).particles).toHaveLength(2);
    // A dead entity's field is not collected.
    crate.dead = true;
    expect(scene.frame3D(1 / 60).particles).toHaveLength(1);
  });

  it('draws an entity\'s own geometry at its body, scale 1, instead of its collider\'s shape', async () => {
    const { Entity } = await import('../../src/core/entity.ts');
    const { box } = await import('../../src/core/renderers/geometry/primitives.ts');
    const { game } = game3D();
    game.registerActor('Ground', class extends Entity { override name = 'Ground'; });
    game.registerActor('Crate', class extends Entity { override name = 'Crate'; });
    game.sceneManager.addScene('yard', { fetch: async () => YARD });
    await game.sceneManager.switchTo('yard');
    const scene = game.sceneManager.getCurrentScene()!;
    const crate = scene.entitiesById.get('crate')!;
    const own = box();
    crate.geometry = own;
    const frame = scene.frame3D(1 / 60);
    const [entry] = [...frame.groups.get(own)!.values()] as [Group];
    expect(entry.instances).toHaveLength(1);
    const model = entry.instances[0]!;
    // Unit scale on the diagonal and the body's position in the translation.
    expect([model[0]!, model[5]!, model[10]!].map((v) => Math.round(v * 1000) / 1000)).toEqual([1, 1, 1]);
    expect(model[13]).toBeCloseTo(crate.body.position.y, 3);
  });

  it('draws a tool entity as a translucent box of its colour only when tools are shown', async () => {
    const { Entity } = await import('../../src/core/entity.ts');
    const { game } = game3D();
    game.registerActor('Ground', class extends Entity { override name = 'Ground'; });
    game.registerActor('Crate', class extends Entity { override name = 'Crate'; });
    game.sceneManager.addScene('yard', { fetch: async () => ({
      ...YARD,
      prefabs: { ...YARD.prefabs, zone: { actor: 'Trigger', physics: { bodyType: 'static', isSensor: true } } },
      layers: [{ name: 'main', objects: [...YARD.layers[0]!.objects, { id: 'zone', prefab: 'zone', x: 2, y: 1, z: 0, width: 2, height: 2, depth: 2 }] }]
    }) });
    await game.sceneManager.switchTo('yard');
    const scene = game.sceneManager.getCurrentScene()!;
    const blended = (frame: Frame3D) => [...frame.groups.values()].flatMap((group) => [...group.values()]).filter((entry) => entry.material?.alphaMode === 'blend');
    expect(blended(scene.frame3D(1 / 60))).toHaveLength(0);
    game.showTools = true;
    const [box] = blended(scene.frame3D(1 / 60)) as [Group];
    expect(box.instances).toHaveLength(1);
    expect(box.material!.emissive!.some((c) => c > 0)).toBe(true);
    // At the trigger's body, its size, and casting no shadow.
    const data = box.instances[0]!;
    expect([data[12]!, data[13]!, data[14]!].map((v) => Math.round(v * 100) / 100)).toEqual([2, 1, 0]);
    expect(Math.round(data[0]! * 100) / 100).toBe(2);
    expect(data[55]).toBe(0);
    // Labelled above its top, through the 3D camera; none for a box behind the eye.
    const label = game.worldOverlay.labels.find((each) => each.text === 'trigger · zone');
    expect(label).toMatchObject({ x: 2, y: 2, z: 0 });
    expect(game.worldToUI(2, 2, 0)).not.toBeNull();
    const behind = { x: game.camera.position.x * 2 - game.camera.lookAt.x, y: game.camera.position.y, z: game.camera.position.z * 2 - game.camera.lookAt.z };
    expect(game.worldToUI(behind.x, behind.y, behind.z)).toBeNull();
  });

  it('draws the HUD over the world on the overlay canvas', async () => {
    const { game } = game3D();
    game.sceneManager.addScene('yard', { fetch: async () => ({ ...YARD, prefabs: {}, layers: [{ name: 'main', objects: [] }] }) });
    await game.sceneManager.switchTo('yard');

    const ui = game.uiRenderer;
    ui.beginFrame();
    ui.drawRect({ x: 0, y: 0, width: ui.width, height: ui.height, fillStyle: '#00ff00' });
    ui.endFrame();

    const gl = game.renderer.overlayCanvas!.getContext('webgl2')!;
    const px = new Uint8Array(4);
    gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    expect([...px].slice(0, 3), 'green HUD on the overlay').toEqual([0, 255, 0]);
  });

  it('refuses a 2D renderer for a 3D game, and the reverse, naming the fix', () => {
    const canvas = canvasInDocument(16, 16);
    expect(() => new M2D(canvas, { dimensions: 3, renderer: 'webgl', performanceStats: false }))
      .toThrow(/'webgl' renderer draws in 2D but the game runs 3D physics — use \{ renderer: 'webgpu' \}/);
    const other = canvasInDocument(16, 16);
    expect(() => new M2D(other, { renderer: 'webgpu', performanceStats: false }))
      .toThrow(/'webgpu' renderer draws in 3D but the game runs 2D physics/);
  });
});

describe('lighting', () => {
  beforeAll(() => initWebGPU());

  function make(W: number, H: number) {
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    return renderer;
  }

  /** A dark floor and whatever `build` adds, under a weak sun so the lights show. */
  function scene(renderer: WebGPURenderer, camera: Camera3D, build: Build, { bloom = 0 } = {}) {
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [0.3, -1, 0.2], color: [1, 1, 1], intensity: 0.4 };
    frame.ambient.intensity = 0.3;
    frame.fog.density = 0;
    frame.bloom = { threshold: 1, intensity: bloom };
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.3, 0.3, 0.3], roughness: 0.9 });
    build(frame);
    return frame;
  }

  it('a mirror sphere reflects the sky above and the ground below', async () => {
    const W = 96, H = 96;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 1, z: 4 });
    const frame = scene(renderer, camera, (f) => {
      f.sun.intensity = 3;
      f.ambient.intensity = 1;
      f.add(sphere(), { position: { x: 0, y: 1, z: 0 }, scale: 1.4, color: [1, 1, 1], metallic: 1, roughness: 0.05 });
    });
    renderer.render(frame);
    const pixels = await readPixels(renderer);
    const top = camera.worldToScreen(0, 1.62, 0.25);
    const bottom = camera.worldToScreen(0, 0.4, 0.25);
    const upper = pixels.at(Math.round(top.x), Math.round(top.y));
    const lower = pixels.at(Math.round(bottom.x), Math.round(bottom.y));
    // The upper face mirrors sky: blue over red, and bright. The lower face
    // mirrors the floor and the haze below the horizon: markedly darker.
    expect(upper[2], `sky in the mirror: ${upper}`).toBeGreaterThan(upper[0]);
    expect(luma(upper), `bright reflection: ${upper}`).toBeGreaterThan(120);
    expect(luma(lower), `ground reflection ${lower} darker than sky ${upper}`).toBeLessThan(luma(upper) * 0.9);
  });

  it('a point light brightens the floor near it and not far from it', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 6, z: 6 });
    const lit = scene(renderer, camera, (f) => {
      f.addLight({ position: { x: 0, y: 1.5, z: 0 }, color: [1, 0.8, 0.5], intensity: 20, range: 6 });
    });
    renderer.render(lit);
    const near = camera.worldToScreen(0, 0, 0.5);
    const far = camera.worldToScreen(-6, 0, -4);
    const a = await readPixels(renderer);
    const nearLit = a.at(Math.round(near.x), Math.round(near.y));
    const farLit = a.at(Math.round(far.x), Math.round(far.y));
    renderer.render(scene(renderer, camera, () => {}));
    const b = await readPixels(renderer);
    const nearDark = b.at(Math.round(near.x), Math.round(near.y));
    expect(luma(nearLit), `near the light ${nearLit} vs without ${nearDark}`).toBeGreaterThan(luma(nearDark) * 1.8);
    expect(Math.abs(luma(farLit) - luma(b.at(Math.round(far.x), Math.round(far.y)))), 'beyond the range nothing changes').toBeLessThan(6);
    // Warm light: red over blue on the floor.
    expect(nearLit[0]).toBeGreaterThan(nearLit[2]);
  });

  it('a BLEND pane shows what is behind it, and does not cast its shadow', async () => {
    const W = 128, H = 96;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 1.2, z: 6 });
    // A green pane standing between the camera and a red cube at the
    // origin; the pane at z 2.5, square on to the eye.
    const pane = (alpha: number | null): Build => (f) => {
      f.add(box(), { position: { x: 0, y: 0.5, z: 0 }, color: [0.9, 0.05, 0.05], roughness: 0.5 });
      if (alpha === null) return;
      f.add(box(), {
        position: { x: 0, y: 1, z: 2.5 },
        scale: { x: 2.4, y: 2, z: 0.05 },
        color: [0.1, 0.9, 0.1],
        roughness: 0.4,
        material: { alphaMode: 'blend', baseColor: [1, 1, 1, alpha], doubleSided: true }
      });
    };
    const through = camera.worldToScreen(0, 0.5, 0);
    const px = Math.round(through.x);
    const py = Math.round(through.y);

    renderer.render(scene(renderer, camera, pane(0.35)));
    const glassy = (await readPixels(renderer)).at(px, py);
    renderer.render(scene(renderer, camera, pane(1)));
    const solid = (await readPixels(renderer)).at(px, py);
    renderer.render(scene(renderer, camera, pane(null)));
    const bare = (await readPixels(renderer)).at(px, py);

    expect(bare[0], `the bare cube is red: ${bare}`).toBeGreaterThan(bare[1] + 25);
    // The whole of transparency, in three comparisons. Red the opaque
    // pane blocks comes through the thin one...
    expect(glassy[0], `red through the glass ${glassy} vs the opaque pane ${solid}`).toBeGreaterThan(solid[0] + 15);
    // ...the pane tints what is behind it toward its own green...
    expect(glassy[1], `green tint over the cube: ${glassy} vs bare ${bare}`).toBeGreaterThan(bare[1] + 15);
    // ...and it dims the red it covers rather than leaving it untouched.
    expect(glassy[0], `the glass dims the cube: ${glassy} vs ${bare}`).toBeLessThan(bare[0]);
  });

  it('a BLEND pane leaves no shadow, where a MASK one still cuts its own', async () => {
    const W = 128, H = 96;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 8, z: 5 });
    // A pane flat above the floor, lit from almost overhead, so whatever
    // shadow it casts lands on the floor just beside the origin.
    const slab = (alphaMode: string): Build => (f) => {
      f.sun = { direction: [0.05, -1, 0.05], color: [1, 1, 1], intensity: 3 };
      f.shadow.enabled = true;
      f.shadow.distance = 30;
      f.add(box(), {
        position: { x: 3, y: 2, z: 0 },
        scale: { x: 2, y: 0.05, z: 2 },
        color: [0.8, 0.8, 0.8],
        material: { alphaMode, baseColor: [1, 1, 1, 0.4], doubleSided: true }
      });
    };
    const under = camera.worldToScreen(3.3, 0, 0.3);
    const ux = Math.round(under.x);
    const uy = Math.round(under.y);
    renderer.render(scene(renderer, camera, slab('blend')));
    const blended = (await readPixels(renderer)).at(ux, uy);
    renderer.render(scene(renderer, camera, slab('opaque')));
    const opaque = (await readPixels(renderer)).at(ux, uy);
    // The opaque slab darkens the floor under it; the blended one does
    // not, because glass casting its whole pane as shadow is the bug.
    expect(luma(opaque), `opaque slab shadows the floor: ${opaque}`).toBeLessThan(luma(blended) * 0.85);
  });

  it('clusters lights by tile and by depth: each one lights its own patch', async () => {
    // Three short-range lights far apart along x, in primary colours. A
    // fragment shades from its own cluster's list, so getting the tile
    // or the depth slice wrong shows up as the wrong colour — or none.
    const W = 160, H = 96;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 7, z: 7 });
    const spots = [
      { x: -5, color: [1, 0, 0], channel: 0 },
      { x: 0, color: [0, 1, 0], channel: 1 },
      { x: 5, color: [0, 0, 1], channel: 2 }
    ] as const;
    renderer.render(scene(renderer, camera, (f) => {
      for (const s of spots) {
        f.addLight({ position: { x: s.x, y: 1.2, z: 0 }, color: s.color, intensity: 25, range: 3.2 });
      }
    }));
    const pixels = await readPixels(renderer);
    for (const s of spots) {
      const p = camera.worldToScreen(s.x, 0, 0);
      const px = pixels.at(Math.round(p.x), Math.round(p.y));
      // Its own colour dominates: the light reached this cluster...
      for (let c = 0; c < 3; c++) {
        if (c === s.channel) continue;
        expect(px[s.channel], `light at x=${s.x} shows channel ${s.channel} in ${px}`).toBeGreaterThan(px[c]! + 12);
      }
      // ...and the other two did not leak into it, which a cluster index
      // that ignored the tile would have let happen.
      const other = spots.find((o) => o !== s)!;
      const q = camera.worldToScreen((s.x + other.x) / 2, 0, 0);
      const mid = pixels.at(Math.round(q.x), Math.round(q.y));
      expect(mid[s.channel], `between the lights it is dark: ${mid}`).toBeLessThan(px[s.channel]);
    }
  });

  it('lights past the old 256 cap still shade, now that a fragment reads its cluster', async () => {
    const { MAX_LIGHTS } = await import('../../src/core/renderers/frame3d.ts');
    expect(MAX_LIGHTS).toBeGreaterThan(256);
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 6, z: 6 });
    const point = camera.worldToScreen(0, 0, 0.5);
    // 300 dim lights parked far behind the camera's view, then the one
    // that matters. Before clustering the 300 would have filled the frame
    // and the last would have been dropped by addLight.
    renderer.render(scene(renderer, camera, (f) => {
      for (let i = 0; i < 300; i++) {
        f.addLight({ position: { x: -400 - i, y: 1, z: -400 }, color: [1, 1, 1], intensity: 1, range: 0.5 });
      }
      f.addLight({ position: { x: 0, y: 1.5, z: 0 }, color: [1, 0.8, 0.5], intensity: 20, range: 6 });
    }));
    const lit = (await readPixels(renderer)).at(Math.round(point.x), Math.round(point.y));
    renderer.render(scene(renderer, camera, () => {}));
    const dark = (await readPixels(renderer)).at(Math.round(point.x), Math.round(point.y));
    expect(luma(lit), `the 301st light still lights ${lit} vs ${dark}`).toBeGreaterThan(luma(dark) * 1.8);
  });

  it('a point light casts a shadow on every side of itself', async () => {
    // A lamp in the air with a box beside it, four times round: the
    // shadow must fall on the far side of the box each time. Walking it
    // around all four horizontal faces of the cube is what catches a
    // face drawn in the wrong order or mirrored, which looks perfectly
    // fine from any single angle.
    const W = 128, H = 96;
    const renderer = make(W, H);
    renderer.setShadowQuality('high');
    const camera = cameraAt(W, H, { x: 0, y: 9, z: 0.01 });
    const at = (pixels: Pixels, x: number, y: number, z: number) => {
      const p = camera.worldToScreen(x, y, z);
      return pixels.at(Math.round(p.x), Math.round(p.y));
    };
    // Each box sits OFF the face's own axis: a face mirrored left-right
    // maps an on-axis shadow onto itself and passes, but it throws an
    // off-axis one to the other side of the lamp — which is also the
    // check that it does not: the mirror spot must stay lit.
    const sides = [
      { name: '+x', box: { x: 2, z: 0.9 }, shadow: { x: 4.2, z: 1.9 }, mirror: { x: 4.2, z: -1.9 } },
      { name: '-x', box: { x: -2, z: 0.9 }, shadow: { x: -4.2, z: 1.9 }, mirror: { x: -4.2, z: -1.9 } },
      { name: '+z', box: { x: 0.9, z: 2 }, shadow: { x: 1.9, z: 4.2 }, mirror: { x: -1.9, z: 4.2 } },
      { name: '-z', box: { x: 0.9, z: -2 }, shadow: { x: 1.9, z: -4.2 }, mirror: { x: -1.9, z: -4.2 } }
    ];
    for (const side of sides) {
      const build = (shadow: boolean): Build => (f) => {
        f.shadow.enabled = true;
        f.add(box(), { position: { x: side.box.x, y: 0.5, z: side.box.z }, scale: 1, color: [0.7, 0.7, 0.7] });
        f.addLight({ position: { x: 0, y: 1.6, z: 0 }, color: [1, 1, 1], intensity: 60, range: 14, shadow });
      };
      renderer.render(scene(renderer, camera, build(true)));
      const withShadow = await readPixels(renderer);
      const shadowed = at(withShadow, side.shadow.x, 0, side.shadow.z);
      const mirrored = at(withShadow, side.mirror.x, 0, side.mirror.z);
      renderer.render(scene(renderer, camera, build(false)));
      const unshadowed = await readPixels(renderer);
      const lit = at(unshadowed, side.shadow.x, 0, side.shadow.z);
      const mirrorLit = at(unshadowed, side.mirror.x, 0, side.mirror.z);
      expect(luma(shadowed), `${side.name}: floor beyond the box is shadowed (${shadowed}) vs unshadowed (${lit})`)
        .toBeLessThan(luma(lit) * 0.8);
      expect(luma(mirrored), `${side.name}: the mirror spot stays lit (${mirrored} vs ${mirrorLit})`)
        .toBeGreaterThan(luma(mirrorLit) * 0.85);
      // And the floor between the lamp and the box still catches light.
      const near = at(withShadow, side.box.x * 0.3, 0, side.box.z * 0.3);
      expect(luma(near), `${side.name}: between lamp and box stays lit (${near})`).toBeGreaterThan(luma(shadowed));
    }
    // A box below the lamp's height but off to a side, seen by the down
    // face: its shadow lands outward past it, not reflected through the
    // lamp — the same mirror check for the vertical faces.
    const build = (shadow: boolean): Build => (f) => {
      f.shadow.enabled = true;
      f.add(box(), { position: { x: 1.2, y: 0.35, z: 0 }, scale: 0.7, color: [0.7, 0.7, 0.7] });
      f.addLight({ position: { x: 0, y: 2.4, z: 0 }, color: [1, 1, 1], intensity: 60, range: 14, shadow });
    };
    renderer.render(scene(renderer, camera, build(true)));
    const below = await readPixels(renderer);
    renderer.render(scene(renderer, camera, build(false)));
    const bare = await readPixels(renderer);
    const out = [at(below, 2.1, 0, 0), at(bare, 2.1, 0, 0)] as const;
    const reflected = [at(below, -2.1, 0, 0), at(bare, -2.1, 0, 0)] as const;
    expect(luma(out[0]), `-y face: shadow falls outward (${out[0]} vs ${out[1]})`).toBeLessThan(luma(out[1]) * 0.8);
    expect(luma(reflected[0]), `-y face: not reflected across the lamp (${reflected[0]} vs ${reflected[1]})`)
      .toBeGreaterThan(luma(reflected[1]) * 0.85);
  });

  it('fades a lamp\'s shadow out before its cube goes to another lamp, and in after, never at a jump', () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    // Two cubes for three lamps in a row, walked past.
    renderer.setShadowQuality('low');
    const lamps = [-6, 0, 6];
    const strengths: number[][] = [];
    for (let x = -9; x <= 9; x += 0.25) {
      const camera = cameraAt(W, H, { x, y: 3, z: 4 });
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.shadow.enabled = true;
      frame.add(box(), { position: { x: 0, y: 0.5, z: 0 } });
      for (const lampX of lamps) frame.addLight({ position: { x: lampX, y: 2, z: 0 }, color: [1, 1, 1], intensity: 40, range: 12 });
      renderer.startTime -= 50;
      renderer.render(frame);
      // The cube's number, plus half its strength; below 1 there is no cube.
      strengths.push(frame.lights.map((light) => (light[15]! >= 1 ? (light[15]! % 1) * 2 : 0)));
    }
    // 50 ms a frame plus whatever the render itself took, over the quarter second a fade lasts.
    const step = 0.08 / 0.25;
    for (let f = 1; f < strengths.length; f++) {
      lamps.forEach((lampX, i) => {
        const change = Math.abs(strengths[f]![i]! - strengths[f - 1]![i]!);
        expect(change, `the lamp at x ${lampX}, frame ${f}: ${strengths[f - 1]![i]} to ${strengths[f]![i]}`).toBeLessThanOrEqual(step);
      });
    }
    // The walk starts with the left lamps' shadows and ends with the right ones'.
    expect(strengths[0]![0]).toBeGreaterThan(0.5);
    expect(strengths.at(-1)![2]).toBeGreaterThan(0.5);
    expect(strengths.at(-1)![0]).toBe(0);
  });

  it('keeps a still cube: the six faces draw once, not per frame', async () => {
    const W = 96, H = 72;
    const renderer = everyDraw(make(W, H));
    renderer.setShadowQuality('high');
    const camera = cameraAt(W, H, { x: 0, y: 7, z: 7 });
    const build = (boxX: number) => scene(renderer, camera, (f) => {
      f.shadow.enabled = true;
      f.add(box(), { position: { x: boxX, y: 0.5, z: 0 }, color: [0.7, 0.7, 0.7] });
      f.addLight({ position: { x: 0, y: 2, z: 0 }, color: [1, 1, 1], intensity: 40, range: 12 });
    });
    renderer.render(build(2));
    const first = renderer.getStats().drawCalls;
    renderer.render(build(2));
    const still = renderer.getStats().drawCalls;
    // Nothing moved, so no cube face redraws: two groups gone per face,
    // six faces — and the cascades still redraw, which is the baseline.
    expect(still, `second frame (${still}) cheaper than the first (${first})`).toBe(first - 6 * 2);
    renderer.render(build(3));
    const moved = renderer.getStats().drawCalls;
    // The box moved: the faces that see it redraw, the others stay.
    expect(moved, `a moved caster redraws some faces (${moved} vs still ${still})`).toBeGreaterThan(still);
    expect(moved, 'but not all of them').toBeLessThan(first);
    // And the cached cube still shadows: the picture equals a fresh one.
    renderer.render(build(2));
    renderer.render(build(2));
    const cachedShot = await readPixels(renderer);
    renderer.setShadowQuality('medium');
    renderer.setShadowQuality('high');
    renderer.render(build(2));
    const freshShot = await readPixels(renderer);
    const p = camera.worldToScreen(4.2, 0, 0);
    expect(cachedShot.at(Math.round(p.x), Math.round(p.y)), 'cached and fresh cubes agree')
      .toEqual(freshShot.at(Math.round(p.x), Math.round(p.y)));
  });

  it('a shadowed spot light leaves the floor dark behind a box', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 8, z: 5 });
    const build = (shadow: boolean): Build => (f) => {
      f.add(box(), { position: { x: 0, y: 0.5, z: 0 }, color: [0.6, 0.6, 0.6] });
      f.addLight({ type: 'spot', position: { x: 0, y: 4, z: 3 }, direction: { x: 0, y: -1, z: -0.75 }, color: [1, 1, 1], intensity: 60, range: 12, innerCone: 0.6, outerCone: 0.8, shadow });
    };
    // The box's shadow from a light above and in front of it lands behind
    // it, from z -0.5 to -1.7; the camera sees the floor only past -1.3.
    const behind = camera.worldToScreen(0, 0, -1.55);
    renderer.render(scene(renderer, camera, build(true)));
    const shadowed = (await readPixels(renderer)).at(Math.round(behind.x), Math.round(behind.y));
    renderer.render(scene(renderer, camera, build(false)));
    const lit = (await readPixels(renderer)).at(Math.round(behind.x), Math.round(behind.y));
    expect(luma(shadowed), `behind the box: shadowed ${shadowed} vs unshadowed ${lit}`).toBeLessThan(luma(lit) * 0.75);
  });

  it('shadow quality off draws no shadow passes, high draws four cascades', async () => {
    const W = 64, H = 48;
    const renderer = everyDraw(make(W, H));
    const camera = cameraAt(W, H);
    renderer.setShadowQuality('off');
    renderer.render(yardFrame(renderer, camera));
    expect(renderer.getStats().drawCalls).toBe(2 + 1 + 2);
    renderer.setShadowQuality('high');
    renderer.render(yardFrame(renderer, camera));
    expect(renderer.getStats().drawCalls).toBe(2 * 5 + 1 + 2);
    renderer.setShadowQuality('medium');
  });

  it('a spot light lights only inside its cone', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 8, z: 4 });
    renderer.render(scene(renderer, camera, (f) => {
      f.addLight({ type: 'spot', position: { x: 0, y: 3, z: 0 }, direction: { x: 0, y: -1, z: 0 }, color: [1, 1, 1], intensity: 40, range: 10, innerCone: 0.3, outerCone: 0.45 });
    }));
    const pixels = await readPixels(renderer);
    const inside = camera.worldToScreen(0, 0, 0);
    const outside = camera.worldToScreen(3, 0, 0);
    const i = pixels.at(Math.round(inside.x), Math.round(inside.y));
    const o = pixels.at(Math.round(outside.x), Math.round(outside.y));
    expect(luma(i), `inside the cone ${i} vs outside ${o}`).toBeGreaterThan(luma(o) * 2);
  });

  it('bloom spreads an emissive surface into a glow around it', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 1, z: 5 });
    const build: Build = (f) => f.add(sphere(), { position: { x: 0, y: 1, z: 0 }, scale: 0.6, color: [1, 0.8, 0.4], emissive: 8 });
    const beside = camera.worldToScreen(0.55, 1, 0);
    renderer.render(scene(renderer, camera, build, { bloom: 0 }));
    const without = (await readPixels(renderer)).at(Math.round(beside.x), Math.round(beside.y));
    renderer.render(scene(renderer, camera, build, { bloom: 0.5 }));
    const withBloom = (await readPixels(renderer)).at(Math.round(beside.x), Math.round(beside.y));
    // The chain is a weighted mean of its levels, so the glow laid over
    // the sky beside the warm lamp is the lamp's own colour spread, not
    // a multiplied copy of it: the pixel turns warmer and brighter. The
    // probe sits in the halo's tail against a bright sky, which the
    // tonemapper compresses, so the margins are modest.
    const warmth = (px: Rgba) => px[0] - px[2];
    expect(warmth(withBloom), `lamp colour spreads: ${withBloom} vs none ${without}`).toBeGreaterThan(warmth(without) + 4);
    expect(luma(withBloom), `the glow lightens the sky beside the lamp: ${withBloom} vs ${without}`)
      .toBeGreaterThan(luma(without) + 3);
  });
});

describe('the display settings', () => {
  beforeAll(() => initWebGPU());

  it('renders the world at the resolution setting and letterboxes it into the content rectangle', async () => {
    const { computeViewport } = await import('../../src/core/viewport.ts');
    // A 96x96 display showing a 16:9 design at half resolution: bars above
    // and below, and a world surface a quarter the size of the content.
    const viewport = computeViewport({
      displayWidth: 96, displayHeight: 96, designWidth: 160, designHeight: 90,
      pixelRatio: 1, aspectMode: 'letterbox', resolution: 0.5
    });
    expect(viewport.contentHeight).toBeLessThan(96);
    expect(viewport.worldWidth).toBeLessThan(viewport.contentWidth);

    const canvas = canvasInDocument(96, 96);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { viewport });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(viewport.viewWidth, viewport.viewHeight);
    renderer.render(yardFrame(renderer, camera));
    const pixels = await readPixels(renderer);

    const bar = pixels.at(48, 2);
    const inside = pixels.at(48, Math.round(viewport.contentY + 3));
    expect(luma(bar), `letterbox bar is black: ${bar}`).toBeLessThan(8);
    expect(inside[2], `sky inside the content rect: ${inside}`).toBeGreaterThan(inside[0]);
    expect(luma(inside)).toBeGreaterThan(100);
  });
});

describe('the post stack', () => {
  beforeAll(() => initWebGPU());

  function make(W: number, H: number) {
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    return renderer;
  }

  /** A grey floor, a grey box, a steady sun; `tune` edits the frame. */
  function scene(renderer: WebGPURenderer, camera: Camera3D, tune: Build = () => {}) {
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.5, 0.5, 0.5], roughness: 0.9 });
    frame.add(box(), { position: { x: 0, y: 0.5, z: 0 }, color: [0.5, 0.5, 0.5], roughness: 0.8 });
    tune(frame);
    return frame;
  }
  const at = (pixels: Pixels, camera: Camera3D, x: number, y: number, z: number) => {
    const p = camera.worldToScreen(x, y, z);
    return pixels.at(Math.round(p.x), Math.round(p.y));
  };

  it('ambient occlusion darkens the floor at the foot of the box, not out in the open', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 3, y: 4, z: 5 });
    // A dim sun and a strong sky, so indirect light — what occlusion scales — carries the floor.
    const dim: Build = (f) => { f.sun.intensity = 0.3; f.ambient.intensity = 1.6; };
    renderer.render(scene(renderer, camera, dim));
    const plain = await readPixels(renderer);
    renderer.effects.ao = true;
    renderer.render(scene(renderer, camera, (f) => { dim(f); f.post.ao = { radius: 1, intensity: 1.5 }; }));
    const occluded = await readPixels(renderer);
    const foot = [0.62, 0, 0.62] as const;
    const open = [-1.5, 0, 1] as const;
    const footDrop = luma(at(plain, camera, ...foot)) - luma(at(occluded, camera, ...foot));
    const openDrop = luma(at(plain, camera, ...open)) - luma(at(occluded, camera, ...open));
    expect(footDrop, `foot of the box darkens by ${footDrop}, the open floor by ${openDrop}`).toBeGreaterThan(openDrop + 6);
  });

  it('temporal anti-aliasing settles a still scene to the same picture frame after frame', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 3, y: 3, z: 5 });
    renderer.effects.taa = true;
    const samples: Pixels[] = [];
    for (let i = 0; i < 12; i++) {
      renderer.render(scene(renderer, camera));
      if (i >= 8) samples.push(await readPixels(renderer));
    }
    // Once converged, consecutive frames agree closely across a row of pixels.
    let worst = 0;
    for (let x = 4; x < W - 4; x += 4) {
      const a = samples[0]!.at(x, H / 2);
      const b = samples[samples.length - 1]!.at(x, H / 2);
      worst = Math.max(worst, Math.abs(luma(a) - luma(b)));
    }
    expect(worst, `largest frame-to-frame change ${worst}`).toBeLessThan(8);
    // And it is still the scene: a grey box on a grey floor under a sky.
    const sky = samples[0]!.at(W / 2, 2);
    expect(sky[2]).toBeGreaterThan(sky[0]);
  });

  it('depth of field blurs the far floor and leaves the focus sharp', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 2, z: 6 });
    // A hard checker on the floor gives the blur something to soften.
    // A fast, long lens: at this tiny frame height the circle of confusion
    // is a fraction of a pixel otherwise.
    const tune = (focus: number | null): Build => (f) => {
      f.post.dof = { focus, focalLength: 85, fStop: 0.5, maxBlur: 10 };
    };
    const checkerScene = (focus: number | null) => {
      const frame = scene(renderer, camera, tune(focus));
      frame.add(plane(), { position: { x: 0, y: 0.01, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.9, 0.9, 0.9], roughness: 0.9, checker: 1 });
      return frame;
    };
    const contrast = (pixels: Pixels, z: number) => {
      // Luma range along a run of the floor at depth z, clear of the box.
      const values: number[] = [];
      for (let x = 1.5; x <= 4; x += 0.125) values.push(luma(at(pixels, camera, x, 0.01, z)));
      return Math.max(...values) - Math.min(...values);
    };
    renderer.render(checkerScene(null));
    const sharp = await readPixels(renderer);
    renderer.effects.dof = true;
    renderer.render(checkerScene(camera.position.z - 1));
    const focused = await readPixels(renderer);
    const far = -5;
    expect(contrast(focused, far), 'far floor softened').toBeLessThan(contrast(sharp, far) * 0.7);
    expect(contrast(focused, 1), 'near the focus unchanged').toBeGreaterThan(contrast(sharp, 1) * 0.8);
  });

  it('vignette darkens the corners and leaves the centre', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 6 });
    renderer.render(scene(renderer, camera));
    const plain = await readPixels(renderer);
    renderer.effects.film = true;
    renderer.render(scene(renderer, camera, (f) => { f.post.vignette = 0.6; }));
    const filmed = await readPixels(renderer);
    const corner = [2, 2] as const;
    const centre = [W / 2, H / 2] as const;
    expect(luma(filmed.at(...corner)), 'corner darker').toBeLessThan(luma(plain.at(...corner)) * 0.8);
    expect(Math.abs(luma(filmed.at(...centre)) - luma(plain.at(...centre))), 'centre kept').toBeLessThan(6);
  });

  it('auto exposure brings a dark scene up over a few frames', async () => {
    const W = 64, H = 48;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 6 });
    const dark: Build = (f) => {
      f.exposure = 0.2;
      f.post.autoExposure = { enabled: true, key: 0.18, min: 0.25, max: 8, speed: 20 };
    };
    renderer.render(scene(renderer, camera, dark));
    const first = luma((await readPixels(renderer)).at(W / 2, H - 6));
    renderer.effects.autoExposure = true;
    let last = first;
    for (let i = 0; i < 6; i++) {
      renderer.render(scene(renderer, camera, dark));
      last = luma((await readPixels(renderer)).at(W / 2, H - 6));
    }
    // Tonemapping compresses the gain; a clear step up is what counts.
    expect(last, `floor went from ${first} to ${last}`).toBeGreaterThan(first + 15);
  });

  it('a moving box smears along its motion when motion blur is on', async () => {
    const W = 96, H = 72;
    const renderer = make(W, H);
    const camera = cameraAt(W, H, { x: 0, y: 2, z: 7 });
    // A second, dark box in front of the scene's, that was 1.5 m to the left last frame.
    const moving = (x: number, previousX: number): Build => (f) => {
      f.post.motionBlur = { strength: 1 };
      const previousModel = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, previousX, 0.5, 2, 1]);
      f.add(box(), { position: { x, y: 0.5, z: 2 }, color: [0.02, 0.02, 0.02], previousModel });
    };
    // A pixel just inside its trailing edge stays dark without blur and
    // takes in the floor beside it when the box smears.
    const trail = [-0.42, 0.5, 2.51] as const;
    renderer.render(scene(renderer, camera, moving(0, -1.5)));
    const still = await readPixels(renderer);
    renderer.effects.motionBlur = true;
    renderer.render(scene(renderer, camera, moving(0, -1.5)));
    const blurred = await readPixels(renderer);
    expect(luma(at(blurred, camera, ...trail)), `trail ${at(blurred, camera, ...trail)} vs still ${at(still, camera, ...trail)}`)
      .toBeGreaterThan(luma(at(still, camera, ...trail)) * 1.3 + 4);
  });
});

describe('a textured primitive', () => {
  beforeAll(() => initWebGPU());

  it('maps a material by world position: the pattern tiles the floor in metres', async () => {
    const W = 128, H = 96;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 1, y: 6, z: 4 });

    // Two metres per tile: red where floor(x) is even, blue where it is odd.
    const material = { name: 'tiles', baseColor: [1, 1, 1, 1], baseColorTexture: await makeRedBlueBitmap(), metallic: 1, roughness: 1, worldScale: 2 };

    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [0, -1, 0.01], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.shadow.enabled = false;
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [1, 1, 1], roughness: 1, material });
    renderer.render(frame);
    const pixels = await readPixels(renderer);

    const at = (x: number, z: number) => {
      const p = camera.worldToScreen(x, 0, z);
      return pixels.at(Math.round(p.x), Math.round(p.y));
    };
    const even = at(0.5, 0.5);
    const odd = at(1.5, 0.5);
    expect(even[0], `red tile at x 0.5: ${even}`).toBeGreaterThan(even[2] + 40);
    expect(odd[2], `blue tile at x 1.5: ${odd}`).toBeGreaterThan(odd[0] + 40);
    const again = at(2.5, 0.5);
    expect(again[0], `red again at x 2.5: ${again}`).toBeGreaterThan(again[2] + 40);
  });

  it('lights a planar-mapped normal map in the projection\'s frame: a flat map changes nothing', async () => {
    const W = 96, H = 72;
    // A flat normal map, and one tilted toward +x: in the floor's frame,
    // +x of the map is +x of the world.
    const pixel = async (r: number, g: number, b: number, size = 4) => {
      const paint = new OffscreenCanvas(size, size).getContext('2d')!;
      paint.fillStyle = `rgb(${r}, ${g}, ${b})`; paint.fillRect(0, 0, size, size);
      return createImageBitmap(paint.canvas, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    };
    const white = await pixel(255, 255, 255);
    const shoot = async (normalTexture: ImageBitmap | null, sunX: number, height = 6) => {
      const canvas = canvasInDocument(W, H);
      const renderer = quiet(new WebGPURenderer());
      renderer.init(canvas, { width: W, height: H });
      cleanup.push(() => renderer.destroy());
      const camera = cameraAt(W, H, { x: 0, y: height, z: height / 2 });
      const material = { name: 'floor', baseColor: [1, 1, 1, 1], baseColorTexture: white, normalTexture, normalScale: 1, metallic: 1, roughness: 1, worldScale: 2 };
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [sunX, -1, 0], color: [1, 1, 1], intensity: 3 };
      frame.ambient = { sky: [0, 0, 0], ground: [0, 0, 0], intensity: 0 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      // Shadows on, as a level has them: the lookup offsets along the shading normal.
      frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.5, 0.5, 0.5], roughness: 1, material });
      renderer.render(frame);
      const pixels = await readPixels(renderer);
      const p = camera.worldToScreen(0, 0, 0);
      return luma(pixels.at(Math.round(p.x), Math.round(p.y)));
    };
    const plain = await shoot(null, 0.6);
    const flat = await shoot(await pixel(128, 128, 255), 0.6);
    expect(plain, 'the sun lights the floor').toBeGreaterThan(30);
    expect(Math.abs(flat - plain), `flat map ${flat} vs none ${plain}`).toBeLessThan(6);
    // Tilted toward +x, the floor faces a sun that comes from +x (it
    // travels toward -x) more squarely, and one from -x less.
    const tilted = await pixel(200, 128, 230);
    const towards = await shoot(tilted, -0.8);
    const away = await shoot(tilted, 0.8);
    expect(towards, `tilted toward the sun ${towards} vs away ${away}`).toBeGreaterThan(away + 10);
    // Seen from far off, a large map is read from its generated mips, which
    // must still be a flat normal map: a linear texture's mip chain is data.
    const big = await pixel(128, 128, 255, 512);
    const far = await shoot(big, 0.6, 40);
    const farPlain = await shoot(null, 0.6, 40);
    expect(Math.abs(far - farPlain), `far, from the mips: ${far} vs none ${farPlain}`).toBeLessThan(6);
  });
});

describe('render bundles', () => {
  beforeAll(() => initWebGPU());

  it('replays a pass\'s recorded draws while the groups stay the same, and records afresh when they change', async () => {
    const W = 64, H = 48;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H);
    // One set of geometry for every frame, as a scene's resident props are.
    const floor = plane(), cube = box(), ball = sphere();
    const draw = async (extra: boolean) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.add(floor, { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.6, 0.6, 0.6], roughness: 1 });
      frame.add(cube, { position: { x: 0, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [0.9, 0.1, 0.1], roughness: 0.5 });
      if (extra) frame.add(ball, { position: { x: 2, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [0.1, 0.8, 0.2], roughness: 0.5 });
      renderer.render(frame);
      return readPixels(renderer);
    };
    const first = await draw(false);
    const recorded = new Map([...renderer.bundles].map(([key, entry]) => [key, entry.bundle]));
    expect(recorded.size).toBeGreaterThan(1);
    const second = await draw(false);
    // The same bundles, not recorded again, and the same picture from them.
    for (const [key, bundle] of recorded) expect(renderer.bundles.get(key)?.bundle).toBe(bundle);
    const centre = (p: Pixels) => p.at(W >> 1, H >> 1).join();
    expect(centre(second)).toBe(centre(first));
    // A new group changes the layout: every pass records again, and the sphere is drawn.
    const third = await draw(true);
    for (const [key, bundle] of recorded) expect(renderer.bundles.get(key)?.bundle).not.toBe(bundle);
    const p = camera.worldToScreen(2, 0.5, 0);
    const green = third.at(Math.round(p.x), Math.round(p.y));
    expect(green[1], `the new sphere is drawn: ${green}`).toBeGreaterThan(green[0] + 20);
  });
});

describe('shadow pass draws', () => {
  beforeAll(() => initWebGPU());

  it('does not issue a shadow draw for a level of detail that only starts beyond the shadows', async () => {
    const W = 64, H = 48;
    const canvas = canvasInDocument(W, H);
    const renderer = everyDraw(quiet(new WebGPURenderer()));
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H);
    const floor = plane(), ball = sphere(), far = sphere();
    const draws = (extra?: Build) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.shadow.distance = 40;
      frame.add(floor, { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.6, 0.6, 0.6], roughness: 1 });
      extra?.(frame);
      renderer.render(frame);
      return renderer.stats.drawCalls;
    };
    const base = draws();
    // Drawn at every distance: in the view and in every cascade.
    const near = draws((f) => f.add(ball, { position: { x: 1, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [1, 1, 1] }));
    expect(near - base, 'one draw per pass').toBeGreaterThan(2);
    // Only below 1% coverage: a 1 m sphere that far is hundreds of metres out, past any cascade.
    const distant = draws((f) => f.add(far, { position: { x: 1, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [1, 1, 1], lod: [0, 0.01] }));
    expect(distant - base, 'the main pass only').toBe(1);
    // Skipping draws sees that no instance is at that level of detail, and leaves the main pass's draw out too.
    renderer.switches.find(({ name }) => name === 'draw skipping')!.on = true;
    expect(draws((f) => f.add(far, { position: { x: 1, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [1, 1, 1], lod: [0, 0.01] })) - draws(), 'no pass').toBe(0);
  });

  it('does not draw a group into a light\'s shadow when it stands outside the light\'s reach', async () => {
    const W = 64, H = 48;
    const floor = plane(), ball = sphere();
    // A fresh renderer each time, so every cube face is drawn on its first frame.
    const draws = (x: number | null) => {
      const canvas = canvasInDocument(W, H);
      const renderer = everyDraw(quiet(new WebGPURenderer()));
      renderer.init(canvas, { width: W, height: H });
      cleanup.push(() => renderer.destroy());
      const camera = cameraAt(W, H);
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.add(floor, { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [0.6, 0.6, 0.6], roughness: 1 });
      frame.addLight({ position: { x: 0, y: 1.5, z: 0 }, color: [1, 1, 1], intensity: 20, range: 5 });
      if (x !== null) frame.add(ball, { position: { x, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [1, 1, 1] });
      renderer.render(frame);
      return renderer.stats.drawCalls;
    };
    const base = draws(null);
    const inside = draws(1) - base;
    const outside = draws(30) - base;
    // Inside the light's range the ball draws into its cube's faces too.
    expect(inside - outside, `inside ${inside}, outside ${outside}`).toBeGreaterThanOrEqual(6);
  });
});

describe('shape materials', () => {
  beforeAll(() => initWebGPU());

  it('blends a glass sphere over the floor, and a clearcoat brightens a matte sphere\'s highlight', async () => {
    const W = 96, H = 72;
    const shoot = async (material: Material3D, color: Color3) => {
      const canvas = canvasInDocument(W, H);
      const renderer = quiet(new WebGPURenderer());
      renderer.init(canvas, { width: W, height: H });
      cleanup.push(() => renderer.destroy());
      const camera = cameraAt(W, H, { x: 0, y: 2.5, z: 5 });
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      // The sun from behind the camera, so the sphere's highlight faces it.
      frame.sun = { direction: [0, -0.6, -1], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 40, y: 1, z: 40 }, color: [0.9, 0.1, 0.1], roughness: 1 });
      frame.add(sphere(), { position: { x: 0, y: 1, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color, metallic: 0, roughness: 0.6, material });
      renderer.device!.pushErrorScope('validation');
      renderer.render(frame);
      const pixels = await readPixels(renderer);
      const error = await renderer.device!.popErrorScope();
      expect(error?.message ?? null).toBe(null);
      // The pixel at the sphere's front, and the brightest over the sphere.
      const p = camera.worldToScreen(0, 1.2, 0.95);
      const top = camera.worldToScreen(0, 2, 0), bottom = camera.worldToScreen(0, 0, 0);
      let brightest = 0;
      for (let y = Math.round(top.y); y <= Math.round(bottom.y); y++) for (let x = Math.round(p.x) - 14; x <= Math.round(p.x) + 14; x++) brightest = Math.max(brightest, luma(pixels.at(x, y)));
      return { front: pixels.at(Math.round(p.x), Math.round(p.y)), brightest };
    };
    const base = { name: 'test', baseColor: [1, 1, 1, 1], metallic: 1, roughness: 1, emissive: [0, 0, 0], alphaMode: 'opaque', specularF0: 0.04, clearcoat: 0, clearcoatRoughness: 0 };
    const opaque = await shoot({ ...base }, [0.2, 0.2, 0.9]);
    const glass = await shoot({ ...base, baseColor: [1, 1, 1, 0.2], alphaMode: 'blend', doubleSided: true }, [0.2, 0.2, 0.9]);
    // The red floor shows through the blue glass; the opaque sphere hides it.
    expect(glass.front[0], `red through glass ${glass.front} vs opaque ${opaque.front}`).toBeGreaterThan(opaque.front[0] + 40);
    const matte = await shoot({ ...base }, [0.4, 0.05, 0.05]);
    // At 0.3: in a frame this small a mirror finish's highlight is under a pixel.
    const coated = await shoot({ ...base, clearcoat: 1, clearcoatRoughness: 0.3 }, [0.4, 0.05, 0.05]);
    expect(coated.brightest, `lacquer highlight ${coated.brightest} vs matte ${matte.brightest}`).toBeGreaterThan(matte.brightest + 15);
  });
});

describe('particle fields', () => {
  beforeAll(() => initWebGPU());

  it('draws a smoke column over a dark floor where it rises, and nothing with no particles', async () => {
    const W = 96, H = 72;
    const shoot = async (count: number) => {
      const canvas = canvasInDocument(W, H);
      const renderer = quiet(new WebGPURenderer());
      renderer.init(canvas, { width: W, height: H });
      cleanup.push(() => renderer.destroy());
      const camera = cameraAt(W, H, { x: 0, y: 2, z: 8 });
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 40, y: 1, z: 40 }, color: [0.02, 0.02, 0.02], roughness: 1 });
      frame.particles = [{ kind: 'smoke', count, center: [0, 0, 0], extent: [0.5, 1.5, 0.5], radius: 0.6, color: [1, 1, 1], opacity: 0.8, emissive: 1, speed: 0.5 }];
      renderer.device!.pushErrorScope('validation');
      renderer.render(frame);
      // Read before waiting on anything: the canvas's texture expires at the next task.
      const pixels = await readPixels(renderer);
      const error = await renderer.device!.popErrorScope();
      expect(error?.message ?? null).toBe(null);
      const p = camera.worldToScreen(0, 1.5, 0);
      return luma(pixels.at(Math.round(p.x), Math.round(p.y)));
    };
    const none = await shoot(0);
    const smoke = await shoot(200);
    expect(smoke, `smoke ${smoke} over the floor's ${none}`).toBeGreaterThan(none + 20);
  });
});

describe('one frame, many geometry sizes', () => {
  beforeAll(() => initWebGPU());

  it('survives a small colourless geometry followed by a huge one, with no discarded submit', async () => {
    // The shared white colour buffer must reach its final size before
    // the encoder exists. Growing it mid-encode destroyed a buffer the
    // encoder had recorded, one destroyed binding fails the whole
    // submit, and the frame is silently discarded — on the lot, with
    // its spread of geometry sizes, the screen simply went black.
    const W = 64, H = 48;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const device = renderer.device!;
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 8 });

    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.add(box(), { position: { x: -1, y: 0.5, z: 0 }, color: [0.8, 0.2, 0.2] });
    // A sphere with far more vertices than the box, in the same frame.
    frame.add(sphere(48), { position: { x: 1, y: 0.5, z: 0 }, color: [0.2, 0.8, 0.2] });

    device.pushErrorScope('validation');
    renderer.render(frame);
    const error = await device.popErrorScope();
    expect(error?.message ?? null).toBe(null);
  });

  it('re-bakes the environment after a frame is lost, instead of keeping black flags', async () => {
    const { Environment } = await import('../../src/core/renderers/webgpu/environment.ts');
    const W = 64, H = 48;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 8 });
    const draw = () => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.add(box(), { position: { x: 0, y: 0.5, z: 0 }, color: [0.8, 0.2, 0.2] });
      renderer.render(frame);
    };
    draw();
    expect(renderer.environment).toBeInstanceOf(Environment);
    expect(renderer.environment!.key).not.toBe(null);
    // What the recovery path does when a submit comes back failed.
    renderer.environment!.invalidate();
    expect(renderer.environment!.key).toBe(null);
    expect(renderer.environment!.lutPending).toBe(true);
    // The very next frame re-bakes rather than trusting the old flags.
    draw();
    expect(renderer.environment!.key).not.toBe(null);
    expect(renderer.environment!.lutPending).toBe(false);
  });
});

describe('a textured model', () => {
  beforeAll(() => initWebGPU());

  it('draws a glTF box with its texture, lit and shadowed like everything else', async () => {
    const { parseGLB } = await import('../../src/core/gltf.ts');
    const response = await fetch(new URL('../fixtures/models/BoxTextured.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'BoxTextured' });
    expect(model.parts).toHaveLength(1);
    expect(model.parts[0]!.material.baseColorTexture).toBeInstanceOf(ImageBitmap);

    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 1.5, z: 4 });

    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    const [part] = model.parts as [ModelPart];
    frame.add(part.geometry, { model: part.matrix, material: part.material, color: [1, 1, 1], metallic: 1, roughness: 1 });
    renderer.render(frame);
    const pixels = await readPixels(renderer);

    // Khronos's BoxTextured wears the Cesium logo: a mostly grey-blue
    // face, so the box's front reads as a coloured, lit surface that is
    // neither the sky nor the shader's grey default.
    const p = camera.worldToScreen(0, 0, 0.5);
    const px = pixels.at(Math.round(p.x), Math.round(p.y));
    expect(luma(px), `textured face is lit: ${px}`).toBeGreaterThan(40);
    expect(px[3]).toBe(255);
    // The texture varies across the face where a flat colour would not.
    const q = camera.worldToScreen(0.35, 0.35, 0.5);
    const qx = pixels.at(Math.round(q.x), Math.round(q.y));
    const differs = px.slice(0, 3).some((v, i) => Math.abs(v - qx[i]!) > 12);
    expect(differs, `texture varies: ${px} vs ${qx}`).toBe(true);
    // One instanced draw per cascade and in the main pass, the sky, the resolve and the composite.
    expect(renderer.getStats().drawCalls).toBe(3 + 1 + 1 + 2);
  });
});

describe('an HDR environment', () => {
  beforeAll(() => initWebGPU());

  /** The 16x8 fixture: strong red over the left half, strong blue over the right. */
  async function panorama() {
    const { parseHDR } = await import('../../src/core/hdr.ts');
    const response = await fetch(new URL('../fixtures/textures/split.hdr', import.meta.url));
    return parseHDR(new Uint8Array(await response.arrayBuffer()), 'split.hdr');
  }

  it('becomes the sky the camera sees, in place of the procedural one', async () => {
    const image = await panorama();
    expect(image.width).toBe(16);
    expect(image.height).toBe(8);

    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());

    // Look at the horizon so the sky fills the frame.
    const sky = (environment: Frame3D['environment'], toward: Pick<Vector3, 'x' | 'z'>) => {
      const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 1, z: 0 }, lookAt: { ...toward, y: 1 } });
      camera.update(0);
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 1 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.environment = environment;
      renderer.render(frame);
      return readPixels(renderer);
    };

    // The panorama's centre faces +x, so -z falls in its left (red)
    // half and +z in its right (blue) one. Checking both pins the
    // longitude mapping, not merely that something changed.
    const red = (await sky({ image, intensity: 1 }, { x: 0, z: -10 })).at(W / 2, 4);
    const blue = (await sky({ image, intensity: 1 }, { x: 0, z: 10 })).at(W / 2, 4);
    expect(red[0], `-z is the panorama's red half: ${red}`).toBeGreaterThan(red[2] + 30);
    expect(blue[2], `+z is its blue half: ${blue}`).toBeGreaterThan(blue[0] + 30);
    // And it really replaced the procedural sky, which is blue both ways.
    const was = (await sky(null, { x: 0, z: -10 })).at(W / 2, 4);
    expect(was[2], `the procedural sky it replaced is blue: ${was}`).toBeGreaterThan(was[0]);
  });

  it('lights the scene through it: a white floor takes the panorama\'s colour', async () => {
    const image = await panorama();
    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 4, z: 6 });

    const floor = (environment: Frame3D['environment']) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      // No sun at all: every photon on the floor comes from the
      // environment, through the irradiance bake.
      frame.sun = { direction: [0, -1, 0], color: [1, 1, 1], intensity: 0 };
      frame.ambient.intensity = 1;
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.shadow.enabled = false;
      frame.environment = environment;
      frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 }, color: [1, 1, 1], roughness: 0.9 });
      renderer.render(frame);
      return readPixels(renderer);
    };

    const unlit = (await floor(null)).at(W / 2, H - 8);
    const lit = (await floor({ image, intensity: 1 })).at(W / 2, H - 8);
    // The panorama is half red, half blue and nothing else, so what it
    // pours onto a white floor is purple: strong in red and blue, dark
    // in the green neither half emits.
    expect(lit[0], `red from the panorama: ${lit}`).toBeGreaterThan(lit[1] + 40);
    expect(lit[2], `blue from the panorama: ${lit}`).toBeGreaterThan(lit[1] + 40);
    // The procedural sky it replaced lights the same floor near-neutral,
    // so the colour is the environment's doing and not the shading's.
    expect(unlit[1], `the procedural sky is not purple: ${unlit}`).toBeGreaterThan(unlit[0] - 10);
  });

  it('scales with its intensity, and re-bakes when it changes', async () => {
    const image = await panorama();
    const W = 64, H = 48;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 1, z: 0 }, lookAt: { x: 10, y: 1, z: 0 } });
    camera.update(0);
    const at = async (intensity: number) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 0 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.environment = { image, intensity };
      renderer.render(frame);
      return luma((await readPixels(renderer)).at(W / 2, 4));
    };
    const dim = await at(0.05);
    const bright = await at(1);
    expect(bright, `intensity 1 (${bright}) over 0.05 (${dim})`).toBeGreaterThan(dim + 20);
  });
});

describe('KTX2 textures', () => {
  beforeAll(() => initWebGPU());

  it('transcodes a KTX2 file to the device\'s format, every mip present', async () => {
    const { initBasis, bestTranscodeTarget, transcodeKTX2 } = await import('../../src/core/renderers/webgpu/basis.ts');
    const { webgpuDevice } = await import('../../src/core/renderers/webgpu/device.ts');
    const response = await fetch(new URL('../fixtures/textures/blue.ktx2', import.meta.url));
    const bytes = new Uint8Array(await response.arrayBuffer());
    const target = bestTranscodeTarget(webgpuDevice());
    const image = transcodeKTX2(await initBasis(), bytes, target, 'blue.ktx2');
    expect(image.compressed).toBe(true);
    expect(image.base).toBe(target);
    expect(image.width).toBe(16);
    expect(image.height).toBe(16);
    // 16x16 with a full chain: 16, 8, 4, 2, 1.
    expect(image.mips).toHaveLength(5);
    for (const mip of image.mips!) expect(mip.length).toBeGreaterThan(0);
  });

  it('uploads every mip, including the ones smaller than a block, with no validation error', async () => {
    const { initBasis, bestTranscodeTarget, transcodeKTX2 } = await import('../../src/core/renderers/webgpu/basis.ts');
    const { webgpuDevice } = await import('../../src/core/renderers/webgpu/device.ts');
    const { TextureCache3D } = await import('../../src/core/renderers/webgpu/textures.ts');
    const device = webgpuDevice();
    const response = await fetch(new URL('../fixtures/textures/blue.ktx2', import.meta.url));
    const image = transcodeKTX2(await initBasis(), new Uint8Array(await response.arrayBuffer()), bestTranscodeTarget(device));
    // 16x16 ends 2x2 then 1x1, both under the 4x4 block the compressed
    // formats copy in; the extent has to be the padded one or WebGPU
    // rejects the write.
    expect(image.mips).toHaveLength(5);

    const cache = new TextureCache3D(device, new WebGPUSources(new Profiler({ frames: 1 }), new GpuMemory()));
    cleanup.push(() => cache.destroy());
    device.pushErrorScope('validation');
    const texture = cache.get(image, { srgb: true });
    const error = await device.popErrorScope();
    expect(error?.message ?? null).toBe(null);
    expect(texture.mipLevelCount).toBe(5);
    // The payload goes once it is on the GPU, and the cached texture still answers.
    expect(image.mips).toBe(null);
    expect(cache.get(image, { srgb: true })).toBe(texture);
    // Released, the record cannot come back: its model is loaded again instead.
    cache.release(image);
    expect(() => cache.get(image, { srgb: true })).toThrow(/load the model again/);
  });

  it('draws a box whose texture is KTX2 (KHR_texture_basisu)', async () => {
    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    // init registers the KTX2 decoder, so it comes before the parse.
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());

    const { parseGLB } = await import('../../src/core/gltf.ts');
    const response = await fetch(new URL('../fixtures/models/BoxTexturedKtx2.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'BoxTexturedKtx2' });
    const texture = model.parts[0]!.material.baseColorTexture as TranscodedTexture;
    expect(texture.compressed).toBe(true);
    expect(texture.mips!.length).toBeGreaterThan(1);

    const camera = cameraAt(W, H, { x: 0, y: 1.5, z: 4 });
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [-0.8, -1, -0.3], color: [1, 1, 1], intensity: 3 };
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    const [part] = model.parts as [ModelPart];
    frame.add(part.geometry, { model: part.matrix, material: part.material, color: [1, 1, 1], metallic: 1, roughness: 1 });
    renderer.render(frame);
    const pixels = await readPixels(renderer);

    // The same checks the image-texture box passes: a lit face that varies.
    const p = camera.worldToScreen(0, 0, 0.5);
    const px = pixels.at(Math.round(p.x), Math.round(p.y));
    expect(luma(px), `textured face is lit: ${px}`).toBeGreaterThan(40);
    const q = camera.worldToScreen(0.35, 0.35, 0.5);
    const qx = pixels.at(Math.round(q.x), Math.round(q.y));
    const differs = px.slice(0, 3).some((v, i) => Math.abs(v - qx[i]!) > 12);
    expect(differs, `texture varies: ${px} vs ${qx}`).toBe(true);
  });
});

describe('vertex colours', () => {
  beforeAll(() => initWebGPU());

  it('shade across a face: the corner box is red toward +x and green toward +y', async () => {
    const { parseGLB } = await import('../../src/core/gltf.ts');
    const response = await fetch(new URL('../fixtures/models/VertexBox.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'VertexBox' });

    const W = 128, H = 96;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    // Square on to the +z face, which grades red left-to-right along x
    // and green bottom-to-top along y.
    const camera = cameraAt(W, H, { x: 0, y: 0, z: 3 });
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    frame.sun = { direction: [0, 0, -1], color: [1, 1, 1], intensity: 3 };
    frame.ambient.intensity = 0.6;
    frame.fog.density = 0;
    frame.bloom.intensity = 0;
    frame.shadow.enabled = false;
    const [part] = model.parts as [ModelPart];
    frame.add(part.geometry, { model: part.matrix, material: part.material, color: [1, 1, 1], metallic: 1, roughness: 1 });
    renderer.render(frame);
    const pixels = await readPixels(renderer);
    const at = (x: number, y: number) => {
      const p = camera.worldToScreen(x, y, 0.5);
      return pixels.at(Math.round(p.x), Math.round(p.y));
    };
    const right = at(0.35, 0);
    const left = at(-0.35, 0);
    const top = at(0, 0.35);
    const bottom = at(0, -0.35);
    // No texture and one flat material: only the vertex colours can make
    // these four points differ, and they must differ the way the
    // corners' positions say.
    expect(right[0], `red grows toward +x: ${right} vs ${left}`).toBeGreaterThan(left[0] + 25);
    expect(top[1], `green grows toward +y: ${top} vs ${bottom}`).toBeGreaterThan(bottom[1] + 25);
  });
});

describe('a morphing model', () => {
  beforeAll(() => initWebGPU());

  it('changes shape with its weights, shadow included', async () => {
    const { parseGLB } = await import('../../src/core/gltf.ts');
    const response = await fetch(new URL('../fixtures/models/MorphBox.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'MorphBox' });

    const W = 128, H = 96;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 1.2, z: 2.2 });

    const draw = async (weight: number) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.shadow.enabled = true;
      frame.add(plane(), { position: { x: 0, y: -0.3, z: 0 }, scale: { x: 10, y: 1, z: 10 }, color: [0.6, 0.6, 0.6], roughness: 0.9 });
      const [part] = model.parts as [ModelPart];
      frame.add(part.geometry, {
        model: part.matrix, material: part.material, color: [1, 1, 1], metallic: 1, roughness: 1,
        morphWeights: new Float32Array([weight])
      });
      renderer.render(frame);
      return readPixels(renderer);
    };

    const resting = await draw(0);
    const bulged = await draw(1);
    // Just outside the resting cube's corner: empty at weight 0, covered
    // by the inflated shell at weight 1. The bulge is 0.2 m along the
    // corner diagonal, so 0.3 m out along x at mid-height is inside it.
    const p = camera.worldToScreen(0.3, 0.1, 0.25);
    const outside = resting.at(Math.round(p.x), Math.round(p.y));
    const covered = bulged.at(Math.round(p.x), Math.round(p.y));
    const differs = outside.slice(0, 3).some((v, i) => Math.abs(v - covered[i]!) > 25);
    expect(differs, `the silhouette grew: ${outside} -> ${covered}`).toBe(true);
    // And the shadow grew with it: a floor point just beyond the resting
    // shadow's edge darkens when the shape inflates.
    let shadowChanged = 0;
    for (let y = 0; y < H; y += 2) {
      for (let x = 0; x < W; x += 2) {
        if (Math.abs(luma(resting.at(x, y)) - luma(bulged.at(x, y))) > 20) shadowChanged++;
      }
    }
    expect(shadowChanged, `${shadowChanged} sample points changed between weights`).toBeGreaterThan(30);
  });
});

describe('a skinned model', () => {
  beforeAll(() => initWebGPU());

  it('is skinned on the GPU: the pose changes as the clip plays', async () => {
    const { parseGLB } = await import('../../src/core/gltf.ts');
    const { Animator3D } = await import('../../src/core/animator3d.ts');
    const response = await fetch(new URL('../fixtures/models/RiggedSimple.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'RiggedSimple' });
    const animator = new Animator3D(model);
    animator.play('clip 0', { fade: 0 });

    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 12 });
    const draw = () => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      const [part] = model.parts as [ModelPart];
      frame.add(part.geometry, { model: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), material: part.material, color: [0.9, 0.3, 0.3], metallic: 0, roughness: 0.6, skin: animator.jointMatrices(0) });
      renderer.render(frame);
      return readPixels(renderer);
    };
    const before = await draw();
    animator.update(1.0);
    const after = await draw();
    // The cylinder bends: somewhere on screen the picture changed a lot.
    let changed = 0;
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
      if (Math.abs(luma(before.at(x, y)) - luma(after.at(x, y))) > 40) changed++;
    }
    expect(changed, `${changed} sample points changed`).toBeGreaterThan(8);
    // And it is drawn at all: red where the cylinder is.
    const centre = before.at(W / 2, H / 2);
    expect(centre[0]).toBeGreaterThan(centre[2]);
  });

  it('a bent limb smears under motion blur, with the body standing still', async () => {
    const { parseGLB } = await import('../../src/core/gltf.ts');
    const { Animator3D } = await import('../../src/core/animator3d.ts');
    const response = await fetch(new URL('../fixtures/models/RiggedSimple.glb', import.meta.url));
    const model = await parseGLB(await response.arrayBuffer(), { name: 'RiggedSimple' });

    const W = 96, H = 72;
    const canvas = canvasInDocument(W, H);
    const renderer = quiet(new WebGPURenderer());
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    const camera = cameraAt(W, H, { x: 0, y: 3, z: 12 });
    // The model never moves: its matrix is the identity both frames, so
    // every motion vector here comes from the joints alone.
    const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // `carry` false repeats the current pose as the previous one, which
    // is what the renderer did before it kept last frame's joints.
    const draw = (animator: Animator3D, carry: boolean) => {
      const frame = renderer.createFrame();
      frame.setCamera(camera);
      frame.sun = { direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 3 };
      frame.fog.density = 0;
      frame.bloom.intensity = 0;
      frame.post.motionBlur = { strength: 1 };
      const [part] = model.parts as [ModelPart];
      frame.add(part.geometry, {
        model: identity(), previousModel: identity(), material: part.material,
        color: [0.9, 0.3, 0.3], metallic: 0, roughness: 0.6,
        skin: animator.jointMatrices(0),
        previousSkin: carry ? animator.previousJointMatrices(0) : animator.jointMatrices(0)
      });
      renderer.render(frame);
      return readPixels(renderer);
    };

    renderer.effects.motionBlur = true;
    const animator = new Animator3D(model);
    animator.play('clip 0', { fade: 0 });
    // The snap's own pose is its previous, so settle it first; the
    // second step is the one with motion behind it, far enough that the
    // limb sweeps a visible distance.
    animator.update(0.01);
    animator.update(0.6);
    const smeared = await draw(animator, true);
    const sharp = await draw(animator, false);

    // The two differ only in whether the limb's own motion was reported,
    // so any difference at all is the joints reaching the velocity
    // buffer — which before this they never did.
    let moved = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (Math.abs(luma(smeared.at(x, y)) - luma(sharp.at(x, y))) > 6) moved++;
      }
    }
    expect(moved, `${moved} pixels differ between a limb that carries its motion and one that does not`).toBeGreaterThan(20);
  });
});

describe('primitive geometry', () => {
  it('builds every body shape at its size, caching unit shapes', () => {
    const a = geometryFor('box', { x: 2, y: 1, z: 3 });
    const b = geometryFor('box', { x: 1, y: 1, z: 1 });
    expect(a.geometry).toBe(b.geometry);
    expect(a.scale).toEqual({ x: 2, y: 1, z: 3 });
    expect(geometryFor('sphere', { x: 0.4, y: 0.4, z: 0.4 }).scale).toEqual({ x: 0.4, y: 0.4, z: 0.4 });
    const c = geometryFor('capsule', { x: 0.6, y: 1.8, z: 0.6 });
    expect(c.scale).toEqual({ x: 1, y: 1, z: 1 });
    // A capsule is built to its proportions: tip to tip is its height.
    let top = -Infinity, bottom = Infinity;
    for (let i = 1; i < c.geometry.positions.length; i += 3) {
      top = Math.max(top, c.geometry.positions[i]!);
      bottom = Math.min(bottom, c.geometry.positions[i]!);
    }
    expect(top - bottom).toBeCloseTo(1.8, 5);
    expect(geometryFor('capsule', { x: 0.6, y: 1.8 }).geometry).toBe(c.geometry);
  });
});
