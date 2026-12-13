import { describe, it, expect, vi, afterEach } from 'vitest';
import { initPhysics, createPhysicsWorld } from '../src/physics.ts';

/**
 * Rapier's `init` replaces its WASM instance when two calls overlap, and a
 * world made on the first then reads the second's memory. The suite's setup
 * loads 2D, so 3D is still unloaded here.
 */
describe('initPhysics', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('tries again after a load that failed', async () => {
    vi.spyOn(WebAssembly, 'instantiate').mockRejectedValueOnce(new Error('no memory'));
    await expect(initPhysics({ dimensions: 3 })).rejects.toThrow('no memory');
    expect(() => createPhysicsWorld({ dimensions: 3 })).toThrow(/not initialized/);
  });

  it('loads a solver once however many callers overlap', async () => {
    const instantiate = vi.spyOn(WebAssembly, 'instantiate');
    await Promise.all([initPhysics({ dimensions: 3 }), initPhysics({ dimensions: 3 }), initPhysics({ dimensions: 3 })]);
    await initPhysics({ dimensions: 3 });
    expect(instantiate).toHaveBeenCalledTimes(1);
    createPhysicsWorld({ dimensions: 3 }).destroy();
  });
});
