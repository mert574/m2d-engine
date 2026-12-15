import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { switchCvar } from '../../src/core/renderers/switches.ts';
import type { BaseRenderer } from '../../src/core/renderers/baseRenderer.ts';

/** The engine's own switches, which a backend's must not shadow. */
const ENGINE_SWITCHES = ['hud', 'tile layers'];

/** What every backend's switches promise. What each one skips is tested beside the backend. */
export function describeSwitchConformance(name: string, make: () => BaseRenderer): void {
  describe(`${name} switches`, () => {
    let renderer: BaseRenderer;
    beforeEach(() => { renderer = make(); });
    afterEach(() => renderer.destroy());

    it('start on, each under a cvar of its own', () => {
      const cvars = renderer.switches.map(({ name }) => switchCvar(name));
      expect(renderer.switches.every(({ on }) => on)).toBe(true);
      expect(new Set(cvars).size).toBe(cvars.length);
      expect(cvars.filter((cvar) => ENGINE_SWITCHES.map(switchCvar).includes(cvar))).toEqual([]);
      expect(cvars.every((cvar) => /^r_dbg_[a-z_]+$/.test(cvar))).toBe(true);
    });

    it('name only switches of their own backend as going off with them', () => {
      const names = new Set(renderer.switches.map(({ name }) => name));
      for (const { name, takes } of renderer.switches) {
        expect(takes.filter((taken) => !names.has(taken) || taken === name), name).toEqual([]);
      }
    });

    it('say when they have taken effect', async () => {
      for (const each of renderer.switches) each.on = false;
      await expect(renderer.whenSwitched()).resolves.toBeUndefined();
      for (const each of renderer.switches) each.on = true;
    });
  });
}
