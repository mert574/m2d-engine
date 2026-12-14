import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';
import type { GpuFrame, GpuTimes } from '../../src/core/profiler/profiler.ts';

/** The WebGL2 renderer's segments. What every backend answers is in the conformance suite. */

const GPU_DISJOINT = 0x8fbb;
/** In milliseconds. The timer gives up after some frames, and a software GPU needs a third of a second for its first. */
const FRAME_INTERVAL = 50;

describe('the 2D renderer\'s GPU segments', () => {
  let renderer: WebGLRenderer;
  let gl: WebGL2RenderingContext;
  let answers: GpuFrame[];
  let next: number;
  const reader = { wantsGpuTimes: true, addGpuFrame(answer: GpuFrame) { answers.push(answer); } };

  beforeEach(() => {
    answers = [];
    next = 1;
    reader.wantsGpuTimes = true;
    renderer = new WebGLRenderer();
    renderer.init(createCanvasElement(96, 72), { width: 96, height: 72 });
    renderer.gpuAskers.add(reader);
    gl = renderer.gl!;
  });
  afterEach(() => renderer.destroy());

  const square = { x: 10, y: 10, width: 40, height: 40, fillStyle: '#f00' };

  function frame(draw: () => void): number {
    renderer.beginGpuFrame(next);
    renderer.clear();
    draw();
    renderer.endGpuFrame();
    return next++;
  }

  function world(): void {
    renderer.beginFrame();
    renderer.drawRect(square);
    renderer.endFrame();
  }

  function screen(part?: 'UI' | 'overlays'): void {
    renderer.beginScreenFrame(part);
    renderer.drawRect({ ...square, isScreenSpace: true });
    renderer.endScreenFrame();
  }

  async function timesFor(number: number): Promise<GpuTimes | 'unavailable'> {
    return vi.waitFor(() => {
      frame(world);
      const answer = answers.find((each) => each.frame === number);
      if (!answer) throw new Error(`no answer for frame ${number}`);
      return answer.times;
    }, { interval: FRAME_INTERVAL, timeout: 10_000 });
  }

  const names = (times: GpuTimes | 'unavailable') => times === 'unavailable' ? times : times.spans.map(({ name }) => name);

  it('follow one another and add up to the total', async () => {
    renderer.setAmbientLight('#222');
    const times = await timesFor(frame(() => {
      renderer.beginFrame();
      renderer.drawRect(square);
      renderer.drawLight({ x: 30, y: 30, radius: 20 });
      renderer.endFrame();
      screen();
      screen('overlays');
      screen('overlays');
    })) as GpuTimes;
    expect(names(times)).toEqual(['world', 'lights', 'post', 'UI', 'overlays']);
    expect(times.spans.every(({ start }) => start === null)).toBe(true);
    expect(times.totalMs).toBeCloseTo(times.spans.reduce((sum, { ms }) => sum + ms, 0), 9);
  });

  it('are only the ones the frame had', async () => {
    expect(names(await timesFor(frame(() => { world(); screen(); })))).toEqual(['world', 'UI']);
  });

  it('are the HUD\'s alone over a world another renderer draws', async () => {
    expect(names(await timesFor(frame(() => { screen(); screen('overlays'); })))).toEqual(['UI', 'overlays']);
  });

  it('are unavailable for every frame a disjoint period touched, and back after it', async () => {
    const getParameter = gl.getParameter.bind(gl) as (name: number) => unknown;
    let disjoint = true;
    gl.getParameter = (name: number) => {
      if (name !== GPU_DISJOINT) return getParameter(name);
      const flag = disjoint;
      disjoint = false;
      return flag;
    };
    const spoiled = [frame(world), frame(world)];
    gl.finish();
    for (const number of spoiled) expect(await timesFor(number)).toBe('unavailable');
    expect(names(await timesFor(frame(world)))).toEqual(['world']);
  });

  it('are measured only while someone asks, and no query is kept after', async () => {
    const created = vi.spyOn(gl, 'createQuery');
    const deleted = vi.spyOn(gl, 'deleteQuery');
    const read = vi.spyOn(gl, 'getQueryParameter');
    reader.wantsGpuTimes = false;
    frame(world);
    expect(created).not.toHaveBeenCalled();

    reader.wantsGpuTimes = true;
    await timesFor(frame(world));
    expect(created).toHaveBeenCalled();

    reader.wantsGpuTimes = false;
    read.mockClear();
    frame(world);
    expect(new Set(deleted.mock.calls.map(([query]) => query)).size).toBe(created.mock.calls.length);
    expect(read).not.toHaveBeenCalled();
  });

  it('use the same few queries however long someone asks', async () => {
    const created = vi.spyOn(gl, 'createQuery');
    for (let i = 0; i < 5; i++) await timesFor(frame(world));
    const few = created.mock.calls.length;
    for (let i = 0; i < 20; i++) await timesFor(frame(world));
    expect(created.mock.calls.length).toBeLessThanOrEqual(few + 4);
  });

  it('are unavailable from a timer that only ever answers 0', () => {
    gl.getQueryParameter = (_query: WebGLQuery, name: number) => name === gl.QUERY_RESULT_AVAILABLE ? true : 0;
    frame(world);
    frame(world);
    expect(answers).toEqual([{ frame: 1, clock: 'webgl2', times: 'unavailable' }]);
  });

  it('give up on a GPU that never answers', () => {
    gl.getQueryParameter = () => false;
    for (let i = 0; i < 20; i++) frame(world);
    expect(answers.map((answer) => [answer.frame, answer.times])).toEqual([1, 2, 3, 4].map((number) => [number, 'unavailable']));
  });

  it('are unavailable for the frames a lost context took with it', () => {
    gl.getQueryParameter = () => false;
    const pending = [frame(world), frame(world)];
    renderer.onContextLost(new Event('webglcontextlost'));
    const during = frame(world);
    expect(answers).toEqual([...pending, during].map((number) => ({ frame: number, clock: 'webgl2', times: 'unavailable' })));
  });
});
