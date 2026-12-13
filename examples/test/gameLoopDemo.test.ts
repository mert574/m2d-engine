import { describe, it, expect, vi } from 'vitest';
import type { M2DOptions } from 'm2d-engine';
import { RecordingRenderer, displayCanvas, installWindowStub, stubDocumentListeners } from 'm2d-engine/testing';
import start from '../../docs/demos/game-loop.ts';

/**
 * The docs' game loop demo, run as its page runs it: its own frame loop,
 * given frames by hand, over a renderer that records instead of drawing.
 */

vi.mock('m2d-engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('m2d-engine')>();
  class RecordedGame extends engine.M2D {
    constructor(canvas: HTMLCanvasElement | null, options: M2DOptions) {
      super(canvas, { ...options, renderer: new RecordingRenderer(), devConsole: false });
    }
  }
  return { ...engine, M2D: RecordedGame };
});

installWindowStub();
stubDocumentListeners();

describe('the game loop demo', () => {
  it('drops the scene\'s balls on the dropper\'s cadence', async () => {
    let frame: FrameRequestCallback = () => {};
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const game = await start(displayCanvas(640, 360));
    const opened = performance.now();
    for (let i = 1; i <= 180; i++) frame(opened + i * 1000 / 60);

    const count = (prefab: string) => [...game.entities].filter((entity) => entity.prefab === prefab).length;
    expect(count('dropper')).toBe(1);
    expect(count('ball')).toBeGreaterThanOrEqual(5);
    expect(count('ball')).toBeLessThanOrEqual(7);
    game.destroy();
    vi.unstubAllGlobals();
  });
});
