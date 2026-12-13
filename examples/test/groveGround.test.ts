import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import type { LevelDocument } from 'm2d-engine/schema';
import type { GroundDetail } from '../src/oblique/groveActors.ts';
import { bootHeadless } from './helpers.ts';

/** The grove's ground detail with the tracks its schema allows: none, an empty one, a single point. */

async function groundWith(path: { x: number; y: number }[] | undefined) {
  const { game } = await bootHeadless('oblique');
  const data = JSON.parse(readFileSync(new URL('../src/oblique/scenes/grove.json', import.meta.url), 'utf8')) as LevelDocument;
  const placed = data.layers!.flatMap((layer) => layer.objects).find((object) => object.prefab === 'groundDetail')!;
  const { path: _shipped, ...properties } = placed.properties!;
  placed.properties = path ? { ...properties, path } : properties;
  game.sceneManager.addScene('grove', { fetch: async () => data });
  await game.sceneManager.switchTo('grove');
  const ground = [...game.entities].find((entity) => entity.prefab === 'groundDetail') as GroundDetail;
  const counts = { segments: ground.segments.length, tufts: ground.tufts.length, flowers: ground.flowers.length };
  game.destroy();
  return counts;
}

describe("the grove's ground detail", () => {
  it.each([
    { track: 'no path', path: undefined },
    { track: 'an empty path', path: [] },
    { track: 'a path of one point', path: [{ x: 400, y: 400 }] }
  ])('grows grass and flowers and wears no track with $track', async ({ path }) => {
    expect(await groundWith(path)).toEqual({ segments: 0, tufts: 3200, flowers: 260 });
  });
});
