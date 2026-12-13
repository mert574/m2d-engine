import { describe, it, expect } from 'vitest';
import type { Entity } from 'm2d-engine';
import { Meteor } from '../src/drift/fieldActors.ts';
import { playHeadless } from './helpers.ts';

/**
 * Salvage Run's meteors shot down to nothing, headless in the real field:
 * big splits into two medium, medium into two small, and small into none.
 */

describe('a meteor shot to pieces', () => {
  it('splits into two of the next size, down to nothing', async () => {
    const { game, run } = await playHeadless('drift', 'field');
    const meteors = () => [...game.entities].filter((entity) => entity instanceof Meteor);
    /** Break one rock, and give the pieces it left. */
    const shatter = (rock: Entity) => {
      const before = new Set(meteors());
      rock.getConstraint('health')!.takeDamage(10_000);
      const pieces = meteors().filter((meteor) => !before.has(meteor));
      run(10);
      return pieces;
    };
    const shape = (meteor: Meteor) => ({ sizeClass: meteor.sizeClass, width: meteor.size.x, height: meteor.size.y });

    const medium = shatter(meteors().find((meteor) => meteor.sizeClass === 'big')!);
    expect(medium.map(shape)).toEqual(Array(2).fill({ sizeClass: 'med', width: 70, height: 70 }));

    const small = shatter(medium[0]!);
    expect(small.map(shape)).toEqual(Array(2).fill({ sizeClass: 'small', width: 43, height: 43 }));
    for (const { position } of small) expect(Number.isFinite(position.x) && Number.isFinite(position.y)).toBe(true);

    expect(shatter(small[0]!)).toEqual([]);
    game.destroy();
  });
});
