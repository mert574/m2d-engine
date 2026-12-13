import { InputSchema } from 'm2d-engine/net';
import type { ChoiceValue, M2D, M2DOptions, Player } from 'm2d-engine';

export interface MatchDefinition {
  /** What a player's held input may be. */
  input: InputSchema;
  /** Options for the headless game (`worldWidth`, `seed`, `fixedTimestep` ...). */
  game?: M2DOptions;
  /** Register everything and enter the first scene. */
  setup(game: M2D, context: { matchId: string }): void | Promise<unknown>;
  /**
   * A player arrived, and has an avatar already when the scene names a
   * `world.player`: the server made one from that object at a free
   * `SpawnPoint`. Set up any state; a scene without a player gives the
   * avatar here (`player.avatar = game.spawn(...)`).
   */
  join?(game: M2D, player: Player): void;
  /** A player is gone for good. By default their entities are removed. */
  leave?(game: M2D, player: Player): void;
  /**
   * Whether a player may record this choice now (the project's `choices`,
   * sent by their client). By default they always may.
   */
  choose?(game: M2D, player: Player, name: string, value: ChoiceValue): boolean;
  /** 8 by default. */
  maxPlayers?: number;
  /** Ticks between state messages; 2 by default. */
  sendEvery?: number;
  /** How long a dropped player's avatar waits for them; 10 by default. */
  reconnectSeconds?: number;
  /** A match that grows past this is ended; 5000 by default. */
  maxEntities?: number;
  /**
   * Send each client only the entities within `radius` of its avatar.
   * Scenery, a player's own avatar and anything `static alwaysRelevant` are
   * always sent. Omitted sends the whole world.
   */
  interest?: { radius: number } | null;
}

/** A definition with its defaults filled in: what a match's worker runs. */
export type Match = Readonly<Required<Omit<MatchDefinition, 'join'>> & Pick<MatchDefinition, 'join'>>;

/**
 * A match definition: the server entry's half of a game. It lives in a
 * module of its own, which each match's worker imports, and it imports the
 * game's shared module (actors, scenes, intents) the browser plays too.
 *
 *   // keepMatch.js
 *   export default defineMatch({
 *     input: KEEP_INPUT,
 *     game: { worldWidth: 4096, worldHeight: 3072 },
 *     async setup(game) { registerKeep(game); await game.sceneManager.switchTo('keep'); },
 *     join(game, player) { player.state = { purse: 0 }; },
 *     leave(game, player) { ... }
 *   });
 */
export function defineMatch(definition: MatchDefinition): Match {
  if (!definition || typeof definition !== 'object') throw new Error('m2d-server: defineMatch needs a definition object');
  const { input, setup, join } = definition;
  if (!(input instanceof InputSchema)) throw new Error('m2d-server: a match needs an InputSchema as `input`');
  if (typeof setup !== 'function') throw new Error('m2d-server: a match needs `setup(game)`');
  if (join !== undefined && typeof join !== 'function') throw new Error('m2d-server: `join` must be a function `join(game, player)`');
  const match: Match = {
    game: {},
    maxPlayers: 8,
    sendEvery: 2,
    reconnectSeconds: 10,
    maxEntities: 5000,
    interest: null,
    leave: removeEntitiesOf,
    choose: () => true,
    ...definition
  };
  if (match.interest !== null) {
    const radius = match.interest?.radius;
    if (!Number.isFinite(radius) || radius <= 0) {
      throw new Error('m2d-server: interest needs a positive radius, in world units');
    }
  }
  for (const key of ['maxPlayers', 'sendEvery', 'maxEntities'] as const) {
    if (!Number.isInteger(match[key]) || match[key] < 1) throw new Error(`m2d-server: ${key} must be a whole number from 1 up`);
  }
  if (!(match.reconnectSeconds >= 0)) throw new Error('m2d-server: reconnectSeconds must be 0 or more');
  return Object.freeze(match);
}

/** The default `leave`: take the player's entities out of the world. */
export function removeEntitiesOf(game: M2D, player: Player): void {
  for (const entity of player.entities) game.removeEntity(entity);
}
