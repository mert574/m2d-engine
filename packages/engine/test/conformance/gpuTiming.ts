import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BaseRenderer } from '../../src/core/renderers/baseRenderer.ts';
import type { GpuAsker, GpuFrame } from '../../src/core/profiler/profiler.ts';

export interface GpuTimingHarness<Renderer extends BaseRenderer> {
  /** The renderer, ready to draw. The suite destroys it. */
  make(): Renderer;
  /** One frame's drawing: the world and the HUD. */
  draw(renderer: Renderer): void;
  /** Every clock the renderer answers on. */
  clocks: readonly string[];
}

/** In milliseconds: a software GPU compiles for seconds before its first answer. */
const PATIENCE = 20_000;
const FRAME_INTERVAL = 16;

function asker(wantsGpuTimes = true) {
  const answers: GpuFrame[] = [];
  return { wantsGpuTimes, answers, addGpuFrame(answer: GpuFrame) { answers.push(answer); } } satisfies GpuAsker & { answers: GpuFrame[] };
}

/**
 * What every backend answers about its GPU time. It holds for one that
 * cannot measure and for one whose answers arrive frames later, so a
 * backend that learns to measure passes the same suite.
 */
export function describeGpuTimingConformance<Renderer extends BaseRenderer>(name: string, harness: GpuTimingHarness<Renderer>): void {
  describe(`${name} GPU timing`, () => {
    let renderer: Renderer;
    let next: number;

    beforeEach(() => {
      renderer = harness.make();
      next = 10;
    });
    afterEach(() => renderer.destroy());

    function frame(during: () => void = () => {}): number {
      const number = next++;
      renderer.beginGpuFrame(number);
      harness.draw(renderer);
      during();
      renderer.endGpuFrame();
      return number;
    }

    /** Draw on until every clock has answered for `number`. */
    async function answersFor(number: number, { answers }: { answers: GpuFrame[] }): Promise<GpuFrame[]> {
      const found = () => answers.filter((answer) => answer.frame === number);
      const deadline = performance.now() + PATIENCE;
      while (performance.now() < deadline && found().length < harness.clocks.length) {
        await new Promise((resolve) => setTimeout(resolve, FRAME_INTERVAL));
        frame();
      }
      return found();
    }

    it('answers once per clock for a frame, with times or with "unavailable"', async () => {
      const reader = asker();
      renderer.gpuAskers.add(reader);
      const answers = await answersFor(frame(), reader);

      expect(answers.map(({ clock }) => clock).sort()).toEqual([...harness.clocks].sort());
      for (const { times } of answers) {
        if (times === 'unavailable') continue;
        expect(times.totalMs).toBeGreaterThan(0);
        for (const span of times.spans) {
          expect(span.name).not.toBe('');
          expect(span.ms).toBeGreaterThanOrEqual(0);
          if (span.start !== null) expect(span.start).toBeGreaterThanOrEqual(0);
        }
      }
    });

    it('measures only while someone wants the times', async () => {
      frame();
      expect(renderer.gpuTiming, 'nobody asks').toBe(false);

      const reader = asker(false);
      renderer.gpuAskers.add(reader);
      frame();
      expect(renderer.gpuTiming, 'someone listens and wants nothing').toBe(false);

      reader.wantsGpuTimes = true;
      const wanted = frame();
      expect(renderer.gpuTiming).toBe(true);
      await answersFor(wanted, reader);

      reader.wantsGpuTimes = false;
      const before = reader.answers.length;
      for (let i = 0; i < 10; i++) {
        frame();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(renderer.gpuTiming).toBe(false);
      expect(reader.answers, 'no answer reaches a reader that left').toHaveLength(before);
      expect(reader.answers.every((answer) => answer.frame >= wanted), 'nor one for a frame before it asked').toBe(true);
    });

    it('answers everyone who asks', async () => {
      const [first, second] = [asker(), asker()];
      renderer.gpuAskers.add(first);
      renderer.gpuAskers.add(second);
      const number = frame();
      const answers = await answersFor(number, first);
      expect(answers).toHaveLength(harness.clocks.length);
      expect(await answersFor(number, second)).toEqual(answers);
    });

    it('decides as the frame begins, so a reader that comes or goes inside one unbalances nothing', () => {
      const reader = asker(false);
      renderer.gpuAskers.add(reader);
      frame(() => { reader.wantsGpuTimes = true; });
      expect(renderer.gpuTiming).toBe(false);
      frame(() => { reader.wantsGpuTimes = false; });
      expect(renderer.gpuTiming).toBe(true);
      frame();
      expect(renderer.gpuTiming).toBe(false);
    });

    it('survives being destroyed inside a frame', () => {
      renderer.gpuAskers.add(asker());
      expect(() => frame(() => renderer.destroy())).not.toThrow();
      renderer = harness.make();
    });
  });
}
