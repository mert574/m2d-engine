import type { CostTable, M2D, ProfileSnapshot } from 'm2d-engine';

/** Runs in the page: every function here is sent to the browser as text, so none uses anything outside itself. */

export interface FrameSample {
  /** How long the page's animation-frame callbacks ran. */
  cpuMs: number;
  /** From the frame's start until the GPU had finished it. */
  frameMs: number;
}

export interface BenchPage {
  game: M2D | null;
  /**
   * Let `count` frames run, then hold. Each is 1/60 s to the page, however long it takes.
   * The next one waits for the GPU: a page that outruns it is blocked at random, and its CPU times mean nothing.
   */
  play(count: number): Promise<FrameSample[]>;
  /** Let frames run until `done` settles, then hold. */
  playUntil(done: Promise<unknown>): Promise<void>;
}

declare global {
  interface Window { m2dBench: BenchPage }
}

/** Before any script of the page: takes over its animation frames and its random numbers, and learns what it draws with. */
export function installBench(): void {
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const waiting = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  let pageTime = 1000;
  window.requestAnimationFrame = (callback) => {
    waiting.set(++lastId, callback);
    return lastId;
  };
  window.cancelAnimationFrame = (id) => { waiting.delete(id); };

  function runFrame(): void {
    pageTime += 1000 / 60;
    const last = lastId;
    for (const [id, callback] of waiting) {
      if (id > last) break;
      waiting.delete(id);
      callback(pageTime);
    }
  }

  const contexts = new Set<WebGL2RenderingContext>();
  const nativeContext = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, ...args: unknown[]) => RenderingContext | null;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
    const context = nativeContext.apply(this, args);
    if (context instanceof WebGL2RenderingContext) contexts.add(context);
    return context;
  } as HTMLCanvasElement['getContext'];

  const devices = new Set<GPUDevice>();
  if (window.GPUAdapter) {
    const nativeDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await nativeDevice.apply(this, args);
      devices.add(device);
      return device;
    };
  }

  const { port1, port2 } = new MessageChannel();
  const nextTask = () => new Promise<void>((resolve) => {
    port1.onmessage = () => resolve();
    port2.postMessage(null);
  });

  async function gpuFinishes(): Promise<void> {
    await Promise.all([...devices].map((device) => device.queue.onSubmittedWorkDone()));
    const fences = [...contexts].map((gl) => ({ gl, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) }));
    for (const { gl } of fences) gl.flush();
    for (const { gl, sync } of fences) {
      while (sync && !gl.isContextLost() && gl.getSyncParameter(sync, gl.SYNC_STATUS) !== gl.SIGNALED) await nextTask();
      gl.deleteSync(sync);
    }
  }

  let seed = 1;
  Math.random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };

  window.m2dBench = {
    game: null,
    async play(count) {
      const samples: FrameSample[] = [];
      while (samples.length < count) {
        await new Promise(nativeFrame);
        const start = performance.now();
        runFrame();
        const cpuMs = performance.now() - start;
        await gpuFinishes();
        samples.push({ cpuMs, frameMs: performance.now() - start });
      }
      return samples;
    },
    playUntil: (done) => new Promise((resolve, reject) => {
      let settled = false;
      const step = () => {
        if (settled) return resolve();
        runFrame();
        nativeFrame(step);
      };
      done.then(() => { settled = true; }, reject);
      nativeFrame(step);
    })
  };
}

export async function enterScene(name: string): Promise<void> {
  const bench = window.m2dBench;
  const gameBoots = new Promise<void>((resolve) => {
    const look = () => bench.game?.sceneManager.currentScene ? resolve() : void setTimeout(look, 20);
    look();
  });
  await bench.playUntil(gameBoots);
  await bench.playUntil(bench.game!.sceneManager.switchTo(name));
}

/** Null for an engine from before the recorder. */
export async function recordFrames(count: number): Promise<ProfileSnapshot | null> {
  const bench = window.m2dBench;
  const { profiler } = bench.game!;
  if (!profiler) return null;
  const FRAMES_UNTIL_THE_GPU_ANSWERS = 10;
  const FRAMES_UNTIL_THE_RECORDER_SETTLES = 20;
  profiler.level = 1;
  await bench.play(FRAMES_UNTIL_THE_RECORDER_SETTLES + count + 1);
  profiler.freeze();
  await bench.play(FRAMES_UNTIL_THE_GPU_ANSWERS);
  const snapshot = profiler.snapshot();
  profiler.level = 0;
  // The last one has no length: the recording froze before the next began.
  return { ...snapshot, frames: snapshot.frames.slice(-count - 1, -1) };
}

/** What each rendering feature costs the scene, with the frames the benchmark plays. */
export async function measureCosts(rounds: number): Promise<CostTable> {
  const bench = window.m2dBench;
  const game = bench.game!;
  if (typeof game.measureCosts !== 'function') throw new Error('this engine has no measureCosts: it is older than phase 12 of the profiler');
  return game.measureCosts({ rounds, play: async (count) => (await bench.play(count)).map(({ frameMs }) => frameMs) });
}

/** Makes every frame `ms` longer, to check that the benchmark notices. */
export function slowEveryFrame(ms: number): void {
  const { camera } = window.m2dBench.game!;
  const update = camera.update.bind(camera);
  camera.update = (deltaTime: number) => {
    const until = performance.now() + ms;
    while (performance.now() < until);
    update(deltaTime);
  };
}

export interface GraphicsAdapters {
  webgl: string;
  webgpu: string;
}

export async function graphicsAdapters(): Promise<GraphicsAdapters> {
  const gl = document.createElement('canvas').getContext('webgl2');
  const names = gl?.getExtension('WEBGL_debug_renderer_info');
  const adapter = await navigator.gpu?.requestAdapter();
  const { vendor, architecture, description } = adapter?.info ?? {};
  return {
    webgl: gl && names ? String(gl.getParameter(names.UNMASKED_RENDERER_WEBGL)) : 'none',
    webgpu: [vendor, architecture, description].filter(Boolean).join(' ') || 'none'
  };
}
