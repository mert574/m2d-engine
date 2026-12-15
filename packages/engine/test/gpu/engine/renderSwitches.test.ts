import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Entity } from '../../../src/core/entity.ts';
import { M2D } from '../../../src/core/m2d.ts';
import { Camera3D } from '../../../src/core/camera3d.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { Profiler } from '../../../src/core/profiler/profiler.ts';
import { WebGLRenderer } from '../../../src/core/renderers/webglRenderer.ts';
import { WebGPURenderer } from '../../../src/core/renderers/webgpuRenderer.ts';
import { box, plane } from '../../../src/core/renderers/geometry/primitives.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { switchCvar } from '../../../src/core/renderers/switches.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { SpriteSheet } from '../../../src/core/spriteSheet.ts';
import { createCanvasElement, displayCanvas, installWindowStub, readWebGLPixels, stubDocumentListeners } from '../../../src/testing/environment.ts';
import { makeSolidImage, makeTileSheet } from '../../helpers/fixtures.ts';
import { PARTICLE_STRIDE } from '../../../src/core/renderers/baseRenderer.ts';
import type { BaseRenderer } from '../../../src/core/renderers/baseRenderer.ts';
import type { Frame3D } from '../../../src/core/renderers/frame3d.ts';
import type { PostEffects } from '../../../src/core/renderers/baseRenderer.ts';

/** Each switch takes its work out of the frame and puts it back. */

const W = 96, H = 72;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function switchOf(renderer: BaseRenderer, name: string) {
  const found = renderer.switches.find((each) => each.name === name);
  if (!found) throw new Error(`no switch called ${name}`);
  return found;
}

describe('a 2D switch', () => {
  interface Drawn { draws: number; counters: Record<string, number>; lightPasses: number }
  type Draw = (renderer: WebGLRenderer) => void;

  function canvas2D() {
    const renderer = new WebGLRenderer();
    const profiler = new Profiler({ frames: 4 });
    renderer.attachProfiler(profiler);
    const canvas = createCanvasElement(W, H);
    renderer.init(canvas, { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    profiler.level = 1;
    const gl = renderer.gl!;
    const draws = [vi.spyOn(gl, 'drawElements'), vi.spyOn(gl, 'drawArrays')];
    const lightPasses = vi.spyOn(renderer.effectsPass!, 'drawLights');
    cleanup.push(() => vi.restoreAllMocks());
    const frame = (prepare: Draw, draw: Draw): Drawn => {
      for (const spy of [...draws, lightPasses]) spy.mockClear();
      renderer.setAmbientLight(null);
      renderer.setPostEffects(null);
      prepare(renderer);
      profiler.beginFrame();
      renderer.clear('#000');
      renderer.beginFrame();
      draw(renderer);
      renderer.endFrame();
      renderer.beginScreenFrame();
      renderer.endScreenFrame();
      profiler.endFrame();
      return {
        draws: draws.reduce((total, spy) => total + spy.mock.calls.length, 0),
        counters: profiler.snapshot().frames.at(-1)!.counters,
        lightPasses: lightPasses.mock.calls.length
      };
    };
    return { renderer, canvas, frame };
  }

  const square = { x: 30, y: 20, width: 16, height: 16, fillStyle: '#f80' };
  const lamp = { x: 40, y: 30, radius: 30 };
  const none: Draw = () => {};
  const particles = new Float32Array(PARTICLE_STRIDE * 3).map((_, i) => [20 + i, 20, 6, 0, 1, 1, 1, 1][i % PARTICLE_STRIDE]!);
  const spark = makeSolidImage(4, 4, '#fff');

  interface Case {
    name: string;
    prepare?: Draw;
    draw: Draw;
    /** The same frame as if the scene never used the feature. */
    without: { prepare?: Draw; draw: Draw };
    /** What the feature alone does, which off must not. */
    signal(drawn: Drawn): number;
  }

  const CASES: Case[] = [
    {
      name: 'lights',
      prepare: (r) => r.setAmbientLight('#222'),
      draw: (r) => { r.drawRect(square); r.drawLight(lamp); },
      without: { draw: (r) => r.drawRect(square) },
      signal: ({ lightPasses }) => lightPasses
    },
    {
      name: 'light shadows',
      prepare: (r) => r.setAmbientLight('#222'),
      draw: (r) => { r.drawRect(square); r.drawLight({ ...lamp, shadows: true }); r.drawShadowCaster({ x: 25, y: 25, width: 6, height: 6 }); },
      without: { prepare: (r) => r.setAmbientLight('#222'), draw: (r) => { r.drawRect(square); r.drawLight(lamp); } },
      signal: ({ counters }) => counters['shadowed lights']!
    },
    {
      name: 'bloom',
      prepare: (r) => r.setPostEffects({ bloom: { strength: 1, threshold: 0 } }),
      draw: (r) => r.drawRect(square),
      without: { prepare: (r) => r.setPostEffects({}), draw: (r) => r.drawRect(square) },
      signal: ({ draws }) => draws
    },
    {
      name: 'blur',
      prepare: (r) => r.setPostEffects({ blur: { strength: 4 } }),
      draw: (r) => r.drawRect(square),
      without: { prepare: (r) => r.setPostEffects({}), draw: (r) => r.drawRect(square) },
      signal: ({ draws }) => draws
    },
    {
      name: 'drop shadows',
      draw: (r) => { r.drawRect({ ...square, shadow: { blur: 4, offsetX: 2, offsetY: 2 } }); r.drawText({ text: 'hi', x: 4, y: 4, fillStyle: '#fff', shadow: { blur: 2 } }); },
      without: { draw: (r) => { r.drawRect(square); r.drawText({ text: 'hi', x: 4, y: 4, fillStyle: '#fff' }); } },
      signal: ({ counters }) => counters['drop shadows']!
    },
    {
      name: 'text',
      draw: (r) => { r.drawRect(square); r.drawText({ text: 'hi', x: 4, y: 4, fillStyle: '#fff' }); },
      without: { draw: (r) => r.drawRect(square) },
      signal: ({ draws }) => draws
    },
    {
      name: 'particles',
      draw: (r) => { r.drawRect(square); r.drawParticles({ image: spark, tileWidth: 4, tileHeight: 4, data: particles }); },
      without: { draw: (r) => r.drawRect(square) },
      signal: ({ draws }) => draws
    }
  ];

  /** Switches that cut an effect from the composite shader, and a uniform only that effect reads. */
  const SHADER_CASES: Array<{ name: string; post: PostEffects; uniform: string }> = [
    { name: 'distortion', post: { distortion: { strength: 0.3 } }, uniform: 'u_distortion' },
    { name: 'glitch', post: { glitch: { strength: 0.5 } }, uniform: 'u_glitch' },
    { name: 'chromatic aberration', post: { chromatic: { strength: 0.02 } }, uniform: 'u_chromatic' },
    { name: 'grade', post: { grade: { shadows: [0.8, 0.9, 1.2], highlights: [1.2, 1, 0.8], saturation: 0.5 } }, uniform: 'u_gradeAmount' },
    { name: 'scanlines', post: { scanlines: { strength: 0.4 } }, uniform: 'u_scanlines' },
    { name: 'grain', post: { grain: { strength: 0.2 } }, uniform: 'u_grain' },
    { name: 'vignette', post: { vignette: { strength: 0.8 } }, uniform: 'u_vignette' },
    { name: 'flash', post: { flash: { color: [1, 0, 0], strength: 0.5 } }, uniform: 'u_flashStrength' }
  ];

  it('is tested for every switch the backend has', () => {
    const { renderer } = canvas2D();
    expect(renderer.switches.map(({ name }) => name).sort()).toEqual([...CASES, ...SHADER_CASES].map(({ name }) => name).sort());
  });

  for (const { name, post, uniform } of SHADER_CASES) {
    it(`${name}: off draws with a composite compiled without it, the first time it is off`, () => {
      const { renderer, canvas, frame } = canvas2D();
      const pass = renderer.effectsPass!;
      const draw: Draw = (r) => { r.drawRect({ x: 0, y: 0, width: W, height: H, fillStyle: '#808080' }); r.drawRect(square); };
      const lit: Draw = (r) => { r.setAmbientLight('#ffffff'); r.setPostEffects(post); };
      frame(lit, draw);
      expect(pass.compositesCompiled).toBe(1);
      expect(pass.compositeInUse!.uniforms[uniform]).toBeTruthy();

      switchOf(renderer, name).on = false;
      frame(lit, draw);
      expect(pass.compositesCompiled).toBe(2);
      expect(pass.compositeInUse!.uniforms[uniform]).toBe(null);
      const off = readWebGLPixels(canvas).data.slice();

      switchOf(renderer, name).on = true;
      frame(lit, draw);
      expect(pass.compositeInUse).toBe(pass.compositeProgram);
      const on = readWebGLPixels(canvas).data.slice();
      // Grain and glitch are random: their own frames differ each time.
      if (name !== 'grain' && name !== 'glitch') expect(off).not.toEqual(on);

      switchOf(renderer, name).on = false;
      frame(lit, draw);
      expect(pass.compositesCompiled).toBe(2);
    });
  }

  it('bloom: off also cuts its glow from the composite', () => {
    const { renderer, frame } = canvas2D();
    switchOf(renderer, 'bloom').on = false;
    frame((r) => r.setPostEffects({ bloom: { strength: 1 }, vignette: { strength: 0.5 } }), (r) => r.drawRect(square));
    expect(renderer.effectsPass!.compositeInUse!.uniforms.u_bloomStrength).toBe(null);
  });

  for (const { name, prepare = none, draw, without, signal } of CASES) {
    it(`${name}: off is the frame without it, and on again is the frame with it`, () => {
      const { renderer, frame } = canvas2D();
      const toggle = switchOf(renderer, name);
      frame(prepare, draw);
      const on = frame(prepare, draw);
      const bare = frame(without.prepare ?? none, without.draw);
      toggle.on = false;
      const off = frame(prepare, draw);
      toggle.on = true;
      const again = frame(prepare, draw);

      expect(signal(on)).toBeGreaterThan(signal(bare));
      expect(signal(off)).toBe(signal(bare));
      expect(off.draws).toBe(bare.draws);
      expect(again).toEqual(on);
    });
  }

  it('changes no pixel while every switch is at its default', () => {
    const { renderer, canvas, frame } = canvas2D();
    const everything: Case = {
      name: 'everything',
      prepare: (r) => { r.setAmbientLight('#444'); r.setPostEffects({ bloom: { strength: 0.5 }, blur: { strength: 1 } }); },
      draw: (r) => {
        for (const { draw } of CASES) draw(r);
      },
      without: { draw: none },
      signal: () => 0
    };
    frame(everything.prepare!, everything.draw);
    const before = readWebGLPixels(canvas).data.slice();
    for (const each of renderer.switches) {
      each.on = false;
      frame(everything.prepare!, everything.draw);
      each.on = true;
    }
    frame(everything.prepare!, everything.draw);
    expect(readWebGLPixels(canvas).data).toEqual(before);
  });
});

describe('a 3D switch', () => {
  beforeAll(() => initWebGPU());

  const ground = plane(), cube = box();
  const lamp = { type: 'point' as const, position: { x: 1, y: 2, z: 1 }, range: 6, intensity: 10, color: [1, 1, 1] as const };
  const spot = { ...lamp, type: 'spot' as const, direction: { x: 0, y: -1, z: 0 } };

  function yard() {
    const renderer = new WebGPURenderer();
    const profiler = new Profiler({ frames: 4 });
    renderer.attachProfiler(profiler);
    renderer.init(createCanvasElement(W, H), { width: W, height: H });
    cleanup.push(() => renderer.destroy());
    profiler.level = 1;
    const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 } });
    camera.update(0);
    const draw = (change: (frame: Frame3D) => void = () => {}) => {
      profiler.beginFrame();
      const next = renderer.createFrame();
      next.setCamera(camera);
      next.shadow.distance = 30;
      next.add(ground, { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 } });
      next.add(cube, { position: { x: 0, y: 0.5, z: 0 } });
      change(next);
      renderer.render(next);
      profiler.endFrame();
      return { drawCalls: renderer.stats.drawCalls, counters: profiler.snapshot().frames.at(-1)!.counters };
    };
    return { renderer, draw };
  }

  const glass = (frame: Frame3D) => frame.add(cube, { position: { x: 2, y: 0.5, z: 0 }, material: { baseColor: [1, 1, 1, 0.5], alphaMode: 'blend' } });
  const motes = (frame: Frame3D) => { frame.particles.push({ kind: 'motes', count: 64 }); };
  const lamps = (frame: Frame3D) => { frame.addLight(lamp); frame.addLight(spot); };

  interface Case3D {
    name: string;
    change?: (frame: Frame3D) => void;
    /** The frame as if the scene never used the feature, where a scene can leave it out. */
    without?: (frame: Frame3D) => void;
    signal(drawn: { drawCalls: number; counters: Record<string, number> }): number;
  }

  const CASES: Case3D[] = [
    { name: 'sky', signal: ({ drawCalls }) => drawCalls },
    { name: 'opaque meshes', signal: ({ drawCalls }) => drawCalls },
    { name: 'transparent meshes', change: glass, signal: ({ drawCalls }) => drawCalls },
    { name: 'particles', change: motes, without: () => {}, signal: ({ drawCalls }) => drawCalls },
    { name: 'point and spot lights', change: lamps, without: () => {}, signal: ({ counters }) => counters['spot shadow passes']! }
  ];

  /** Switches that cut a feature from a shader, and the pipelines compiled without it. */
  const SHADER_CASES: Array<{ name: string; feature: string; pipelines: (renderer: WebGPURenderer) => GPURenderPipeline[] }> = [
    { name: 'normal maps', feature: 'normal_maps', pipelines: (r) => [...r.meshPipelines!.flat(), ...r.transparentPipelines!.flat(), ...r.transparentBackPipelines!] },
    { name: 'reflections', feature: 'reflections', pipelines: (r) => [...r.meshPipelines!.flat(), ...r.transparentPipelines!.flat(), ...r.transparentBackPipelines!] },
    { name: 'fog', feature: 'fog', pipelines: (r) => [r.postPipelines!.pipelines.resolve] },
    { name: 'film', feature: 'film', pipelines: (r) => [r.postPipelines!.pipelines.composite] }
  ];

  it('is tested for every switch the backend has', () => {
    const { renderer } = yard();
    expect(renderer.switches.map(({ name }) => name).sort())
      .toEqual([...CASES, ...SHADER_CASES, ...TARGET_CASES].map(({ name }) => name).concat('environment rebakes', 'draw skipping', 'shadow detail', 'level fade').sort());
  });

  /** Switches that rebuild the main pass's targets, and what shows they are gone. */
  const TARGET_CASES: Array<{ name: string; gone(renderer: WebGPURenderer, drawn: { drawCalls: number }, on: { drawCalls: number }): void }> = [
    { name: 'msaa', gone: (r) => expect(r.views[0]!.colorTextures).toEqual([]) },
    // Ambient occlusion and depth of field read it, and go with it.
    { name: 'normal depth', gone: (_, off, on) => expect(off.drawCalls).toBeLessThan(on.drawCalls) },
    // Motion blur reads it, and goes with it.
    { name: 'velocity', gone: (_, off, on) => expect(off.drawCalls).toBeLessThan(on.drawCalls) }
  ];

  it('the player\'s multisampling and the velocity that TAA and motion blur read reshape the main pass', () => {
    const { renderer, draw } = yard();
    const reshaped = (frame: { counters: Record<string, number> }) => (frame.counters['draw lists recorded: targets changed'] ?? 0) > 0;
    draw();
    expect(renderer.views[0]!.colorTextures).not.toEqual([]);
    renderer.effects.msaa = false;
    expect(reshaped(draw())).toBe(true);
    expect(renderer.views[0]!.colorTextures).toEqual([]);
    renderer.effects.msaa = true;
    expect(reshaped(draw())).toBe(true);
    expect(renderer.views[0]!.colorTextures).not.toEqual([]);

    renderer.effects.taa = false;
    expect(reshaped(draw()), 'motion blur still reads velocity').toBe(false);
    renderer.effects.motionBlur = false;
    expect(reshaped(draw()), 'nothing reads velocity').toBe(true);
    expect(reshaped(draw())).toBe(false);
    renderer.effects.taa = true;
    expect(reshaped(draw()), 'TAA reads velocity again').toBe(true);
  });

  for (const { name, gone } of TARGET_CASES) {
    it(`${name}: goes off and on again in a running frame with no validation error, and the frame after matches the one before`, async () => {
      const { renderer, draw } = yard();
      // A temporal filter jitters by frame number, so no two frames would match.
      renderer.effects.taa = false;
      const post = (frame: Frame3D) => {
        frame.post.ao.intensity = 1;
        frame.post.dof.focus = 4;
        frame.post.motionBlur.strength = 1;
      };
      draw(post);
      const on = draw(post);
      const before = (await renderer.readPixels()).data;
      const device = renderer.device!;
      device.pushErrorScope('validation');
      switchOf(renderer, name).on = false;
      await renderer.whenSwitched();
      draw(post);
      const off = draw(post);
      gone(renderer, off, on);
      switchOf(renderer, name).on = true;
      await renderer.whenSwitched();
      draw(post);
      draw(post);
      const after = (await renderer.readPixels()).data;
      expect((await device.popErrorScope())?.message ?? null).toBe(null);
      expect(after).toEqual(before);
    });
  }

  for (const { name, feature, pipelines } of SHADER_CASES) {
    it(`${name}: off draws with pipelines compiled without it, once compiled, and only the first time`, async () => {
      const { renderer, draw } = yard();
      draw();
      const compiled = { mesh: renderer.meshVariantsCompiled, resolve: renderer.postPipelines!.variants.resolve.compiled, composite: renderer.postPipelines!.variants.composite.compiled };
      expect(compiled).toEqual({ mesh: 1, resolve: 1, composite: 1 });
      const defaults = pipelines(renderer);

      switchOf(renderer, name).on = false;
      await renderer.whenSwitched();
      draw();
      const without = pipelines(renderer);
      for (const pipeline of without) expect(pipeline.label).toMatch(new RegExp(`without ${feature}$`));
      const after = { mesh: renderer.meshVariantsCompiled, resolve: renderer.postPipelines!.variants.resolve.compiled, composite: renderer.postPipelines!.variants.composite.compiled };
      expect(Object.values(after).reduce((a, b) => a + b) - 3).toBe(1);

      switchOf(renderer, name).on = true;
      await renderer.whenSwitched();
      draw();
      expect(pipelines(renderer)).toEqual(defaults);

      switchOf(renderer, name).on = false;
      await renderer.whenSwitched();
      draw();
      expect(pipelines(renderer)).toEqual(without);
    });
  }

  for (const { name, change, without, signal } of CASES) {
    it(`${name}: off takes its work out, and on again puts it back`, () => {
      const { renderer, draw } = yard();
      const toggle = switchOf(renderer, name);
      draw(change);
      const on = draw(change);
      toggle.on = false;
      const off = draw(change);
      toggle.on = true;
      const again = draw(change);

      expect(signal(off)).toBeLessThan(signal(on));
      if (without) expect(off).toEqual(draw(without));
      expect(signal(again)).toBe(signal(on));
    });
  }

  it('environment rebakes: off keeps the first bake and bakes no other, on again bakes the sky as it is', () => {
    const { renderer, draw } = yard();
    switchOf(renderer, 'environment rebakes').on = false;
    expect(draw().counters['environment bakes']).toBe(1);
    expect(draw((frame) => { frame.sun.intensity = 9; }).counters['environment bakes']).toBe(0);
    switchOf(renderer, 'environment rebakes').on = true;
    expect(draw((frame) => { frame.sun.intensity = 9; }).counters['environment bakes']).toBe(1);
  });

  it('draw skipping: off issues the draws the cull leaves empty, and changes no pixel', async () => {
    const { renderer, draw } = yard();
    renderer.effects.taa = false;
    const near = box(), far = box(), behind = box(), edge = box();
    // The camera stands at z 8 looking at the origin, its view about 6.5 m to each side there.
    // The levels' boundary, 0.2 of the view, sits between the two boxes' coverage: 0.22 and 0.17.
    const scene = (frame: Frame3D) => {
      frame.add(near, { position: { x: -2, y: 0.5, z: 2 }, lod: [0.2, Infinity] });
      frame.add(far, { position: { x: -2, y: 0.5, z: 2 }, lod: [0, 0.2] });
      frame.add(near, { position: { x: 2, y: 0.5, z: 0 }, lod: [0.2, Infinity] });
      frame.add(far, { position: { x: 2, y: 0.5, z: 0 }, lod: [0, 0.2] });
      frame.add(behind, { position: { x: 0, y: 0.5, z: 14 } });
      frame.add(edge, { position: { x: 7, y: 0.5, z: 0 } });
    };
    draw(scene);
    const on = draw(scene);
    const pixels = (await renderer.readPixels()).data;
    switchOf(renderer, 'draw skipping').on = false;
    draw(scene);
    const off = draw(scene);
    expect(off.drawCalls).toBeGreaterThan(on.drawCalls);
    expect((await renderer.readPixels()).data).toEqual(pixels);
  });

  it('changes nothing drawn while every switch is at its default', () => {
    const { renderer, draw } = yard();
    const everything = (frame: Frame3D) => { glass(frame); motes(frame); lamps(frame); };
    draw(everything);
    const before = draw(everything);
    for (const each of renderer.switches) {
      each.on = false;
      draw(everything);
      each.on = true;
    }
    draw(everything);
    expect(draw(everything)).toEqual(before);
  });
});

describe('the engine\'s switches', () => {
  beforeAll(async () => {
    stubDocumentListeners();
    globalThis.requestAnimationFrame = () => 0;
    await initPhysics({ dimensions: 3 });
    await initWebGPU();
  });
  beforeEach(() => installWindowStub());

  async function play(dimensions: 2 | 3) {
    const game = new M2D(displayCanvas(W, H), { width: W, height: H, performanceStats: false, ...(dimensions === 3 && { dimensions: 3, worldWidth: 20, worldHeight: 20 }) });
    cleanup.push(() => game.destroy());
    game.registerActor('Actor', class extends Entity {});
    game.sceneManager.addScene('level', { fetch: async () => ({
      version: SCENE_VERSION, type: 'level', name: 'level', world: { dimensions }, layers: [{ name: 'main', objects: [] }]
    }) });
    await game.sceneManager.switchTo('level');
    game.lastTime = 1000;
    return game;
  }
  const frame = (game: M2D) => game.update(game.lastTime + 1000 / 60);

  it('are cvars for every switch, never saved, with the player\'s own effect toggles listed beside them in 3D', async () => {
    const flat = await play(2);
    const deep = await play(3);
    for (const game of [flat, deep]) {
      const own = game.renderSwitches.filter(({ cvar }) => cvar.startsWith('r_dbg_'));
      expect(own.map(({ cvar }) => cvar).sort()).toEqual([
        ...game.renderer.switches.map(({ name }) => switchCvar(name)),
        'r_dbg_hud', ...(game.renderer.dimensions === 2 ? ['r_dbg_tile_layers'] : [])
      ].sort());
      for (const { cvar } of own) expect(game.cvars.describe(cvar)).toMatchObject({ persist: false, default: true });
    }
    expect(flat.renderSwitches.some(({ cvar }) => !cvar.startsWith('r_dbg_'))).toBe(false);
    expect(deep.renderSwitches.filter(({ cvar }) => !cvar.startsWith('r_dbg_')).map(({ cvar }) => cvar))
      .toEqual(['r_taa', 'r_ao', 'r_dof', 'r_motionblur', 'r_autoexposure', 'r_bloom', 'r_msaa']);
    expect(flat.renderSwitches.find(({ cvar }) => cvar === 'r_dbg_lights')!.takes).toEqual(['r_dbg_light_shadows']);
  });

  it('r_framepacing asks for the next frame only once the GPU has finished the last, and off at once', async () => {
    const game = await play(3);
    game.running = true;
    const requested = vi.fn(() => 0);
    const before = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = requested;
    try {
      expect(game.cvars.get('r_framepacing')).toBe(true);
      frame(game);
      // The Radeon's stutter: frames queued behind a slow GPU came out in bursts.
      expect(requested).not.toHaveBeenCalled();
      await (game.renderer as WebGPURenderer).device!.queue.onSubmittedWorkDone();
      await vi.waitFor(() => expect(requested).toHaveBeenCalledTimes(1));

      game.cvars.set('r_framepacing', false, { save: false });
      frame(game);
      expect(requested).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.requestAnimationFrame = before;
    }
  });

  it('a renderer\'s switch, set through its cvar', async () => {
    const game = await play(2);
    game.cvars.set('r_dbg_text', false);
    expect(switchOf(game.renderer, 'text').on).toBe(false);
    game.cvars.set('r_dbg_text', true);
    expect(switchOf(game.renderer, 'text').on).toBe(true);
  });

  it('tile layers: off draws none of their tiles', async () => {
    const game = await play(2);
    const sheet = new SpriteSheet(makeTileSheet(), 16, 16, game);
    sheet.define('tile', 0, 0);
    game.layers.addLayer('ground', game.layers.constructLayer(sheet, 4, 4, 16, { anim: 'tile' }), { zIndex: -1 });
    frame(game);
    const tiles = game.renderer.stats.spritesDrawn;
    expect(tiles).toBeGreaterThan(0);
    game.cvars.set('r_dbg_tile_layers', false);
    frame(game);
    expect(game.renderer.stats.spritesDrawn).toBe(0);
    game.cvars.set('r_dbg_tile_layers', true);
    frame(game);
    expect(game.renderer.stats.spritesDrawn).toBe(tiles);
  });

  it('HUD: off draws none of the scene\'s UI, in 2D and 3D', async () => {
    for (const dimensions of [2, 3] as const) {
      const game = await play(dimensions);
      const ui = vi.spyOn(game.sceneManager.getCurrentScene()!, 'drawUI');
      frame(game);
      game.cvars.set('r_dbg_hud', false);
      frame(game);
      game.cvars.set('r_dbg_hud', true);
      frame(game);
      expect(ui).toHaveBeenCalledTimes(2);
    }
  });
});
