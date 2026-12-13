/**
 * The players in a game, mounted as `game.players`.
 *
 * Every game has one: the `local` player, whose input is the game's own
 * `game.input.snapshot`. A single-player game never needs to know more. A
 * server adds a `Player` per connection and feeds each one its snapshots
 * (from an `InputGate`) and its intents (through an `IntentQueue`), and the
 * same actors and constraints run unchanged, because they read input
 * through `entity.input`: the snapshot of the player who owns the entity,
 * or the local player's when nobody does.
 *
 * Ownership is `entity.playerId`. A player's input reaches only the
 * entities that carry their id, which is the whole of "a client drives
 * only its own entities". `player.avatar` is the one entity the game
 * treats as the player's body, for distance checks on intents.
 *
 * Each tick, before anything updates, `sample` takes every player's
 * snapshot and `applyIntents` runs the intents filed for the tick in a
 * deterministic order: players by id, rotated by the tick so a different
 * player goes first each tick, then each player's by sequence number.
 * When two players want the last of something in the same tick, the one
 * whose turn it is gets it and the other is refused by the game's own
 * rule; the order is a function of the tick, so every replay agrees.
 */

import { InputSnapshot } from './input/snapshot.ts';
import { IntentQueue } from '../net/intents.ts';
import type { ChoiceValue } from './choices.ts';
import type { Entity } from './entity.ts';
import type { SnapshotJSON } from './input/snapshot.ts';
import type { M2D } from './m2d.ts';
import type { IntentAnswer } from '../net/client.ts';
import type { ViolationMeter } from '../net/input.ts';
import type { IntentSet } from '../net/intents.ts';
import type { PlayerEvent, PlayerEventMap } from '../net/replication.ts';

/** What a player event carries: the game's own declaration in `PlayerEventMap`, or any plain data. */
export type PlayerEventData<K extends string> = K extends keyof PlayerEventMap ? PlayerEventMap[K] : Record<string, unknown>;

/** Where a remote player's input comes from, called once a tick. */
export type SnapshotSource = () => InputSnapshot | SnapshotJSON | null | undefined;

export class Player {
  game: M2D;
  id: string;
  /** Whether the player reads the game's own input. */
  local: boolean;
  /** The entity the game treats as this player's body. */
  avatar: Entity | null;
  /** Any per-player state the game keeps: inventory, gold, score. */
  state: Record<string, unknown>;
  intents: IntentQueue | null;
  /** Shared with the player's input gate, on a server. */
  meter: ViolationMeter | null;
  /** Events for this player's presentation, raised by simulation code. See `notify`. */
  events: PlayerEvent[];

  constructor(game: M2D, id: string, local: boolean) {
    this.game = game;
    this.id = id;
    this.local = local;
    this.avatar = null;
    this.state = {};
    this.fillChoices();
    this.intents = null;
    this.meter = null;
    this.#snapshot = InputSnapshot.empty();
    this.#source = null;
    this.#nextSeq = 1;
    this.#waiting = new Map();
    this.events = [];
    this.#listeners = new Map();
  }

  #snapshot: InputSnapshot;
  #source: SnapshotSource | null;
  #nextSeq: number;
  #waiting: Map<number, (answer: IntentAnswer) => void>;
  #listeners: Map<string, Set<(data: never) => void>>;

  /**
   * Tell this player's presentation that something happened: a pickup, a
   * level complete, a hit to show. Called from simulation code. Alone, the
   * local player's listeners hear it after the frame's ticks; on a server,
   * the event travels to the player's client, whose listeners hear it.
   * `data` must be plain data. A name the game declares in `PlayerEventMap`
   * takes exactly its payload.
   */
  notify<K extends string>(name: K, ...[data]: K extends keyof PlayerEventMap ? [data: PlayerEventMap[K]] : [data?: object]): void {
    // Bounded: a player whose events nobody drains must not grow forever.
    if (this.events.length >= 256) this.events.shift();
    this.events.push([name, data ?? {}] as PlayerEvent);
  }

  /**
   * Listen for `notify` events. Presentation code: a HUD, a sound, a
   * screen. Returns a function that stops listening.
   */
  on<K extends string>(name: K, handler: (data: PlayerEventData<K>) => void): () => boolean {
    let set = this.#listeners.get(name);
    if (!set) this.#listeners.set(name, set = new Set());
    const listeners = set;
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  /** Hand events to listeners. The engine calls it each frame for the local player. */
  dispatch(events: readonly PlayerEvent[]): void {
    for (const [name, data] of events) {
      for (const handler of [...(this.#listeners.get(name) ?? [])]) handler(data as never);
    }
  }

  /** Take the events raised since the last drain. */
  drainEvents(): PlayerEvent[] {
    return this.events.splice(0);
  }

  /**
   * The project's choices a state is missing: the local player's as they
   * stand, anyone else's at the initial. Run when a player is made, and
   * again after anything that replaces their state (a match's `join`, a
   * restored snapshot), since the choices are the player's to keep.
   */
  fillChoices(): void {
    const choices = this.game.choices;
    if (!choices) return;
    for (const [name, value] of Object.entries<ChoiceValue>(this.local ? choices.all : choices.initials)) {
      if (!(name in this.state)) this.state[name] = value;
    }
  }

  /** This tick's input. The local player's is the game's snapshot. */
  get snapshot(): InputSnapshot {
    return this.local ? this.game.input!.snapshot : this.#snapshot;
  }

  /**
   * Where a remote player's snapshots come from, called once per tick. On
   * a server, `() => gate.take(game.time.steps)`.
   */
  setSnapshotSource(source: SnapshotSource | null): void {
    if (this.local) throw new Error('M2D players: the local player reads game.input; set a snapshot source on game.input instead');
    this.#source = source ?? null;
  }

  /** Take this tick's snapshot. The engine calls it. */
  sample(): void {
    if (this.local) return;
    const fed = this.#source?.();
    this.#snapshot = fed instanceof InputSnapshot
      ? fed
      : fed ? InputSnapshot.from(fed) : InputSnapshot.empty();
  }

  /** The entities this player owns. */
  get entities(): Entity[] {
    return [...this.game.entities].filter((entity) => entity.playerId === this.id);
  }

  /**
   * Make a request of the simulation as this player, the way a client
   * does: filed now, applied at the start of the next tick. Resolves with
   * the result once it has run. A game uses this for its own UI, so the
   * same code works alone and online.
   */
  send(name: string, args: Record<string, unknown> = {}): Promise<IntentAnswer> {
    // A client: the server runs the intent and the answer comes back.
    if (this.local && this.game.net) return this.game.net.sendIntent(name, args);
    if (!this.intents) return Promise.reject(new Error('M2D players: no intents are registered; call game.registerIntents first'));
    const seq = this.#nextSeq++;
    const filed = this.intents.submit({ seq, name, args });
    if (!filed.accepted) return Promise.resolve({ ok: false, reason: filed.reason ?? undefined });
    return new Promise((resolve) => { this.#waiting.set(seq, resolve); });
  }

  /**
   * Run the intents filed for `tick`; settle any `send` waiting on them.
   * The local player's results are consumed here. A remote player's stay
   * on `intents.results` for the connection to send back.
   */
  applyIntents(tick: number): void {
    if (!this.intents) return;
    this.intents.apply(tick, this, this.game);
    const results = this.local ? this.intents.drainResults() : this.intents.results;
    if (this.#waiting.size === 0) return;
    for (const result of results) {
      const resolve = this.#waiting.get(result.seq);
      if (!resolve) continue;
      this.#waiting.delete(result.seq);
      resolve(result.ok ? { ok: true } : { ok: false, reason: result.reason });
    }
  }
}

export class Players {
  game: M2D;
  map: Map<string, Player>;
  intentSet: IntentSet | null;
  /** The player at the keyboard. */
  local: Player;

  constructor(game: M2D) {
    this.game = game;
    this.map = new Map();
    this.intentSet = null;
    this.local = this.add('local', { local: true });
  }

  /**
   * Add a player. On a server, one per connection.
   * @param id - Unique, stable for the connection's life.
   * @param options.meter - Shared with the player's input gate.
   */
  add(id: string, { local = false, meter }: { local?: boolean; meter?: ViolationMeter } = {}): Player {
    if (typeof id !== 'string' || id === '') throw new Error('M2D players: a player id must be a non-empty string');
    if (this.map.has(id)) throw new Error(`M2D players: '${id}' is already a player`);
    const player = new Player(this.game, id, local);
    if (this.intentSet) player.intents = this.#queueFor(this.intentSet, meter);
    player.meter = meter ?? null;
    this.map.set(id, player);
    return player;
  }

  /** Remove a player. Their entities keep their `playerId` and read empty input. */
  remove(id: string): boolean {
    if (id === 'local') throw new Error('M2D players: the local player cannot be removed');
    return this.map.delete(id);
  }

  get(id: string): Player | null {
    return this.map.get(id) ?? null;
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  /** Every player, by id, which is the order intents apply in. */
  get all(): Player[] {
    return [...this.map.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * The bodies the world should treat as "a player": every player's living
   * avatar, or `game.player` when no player has claimed one (a scene that
   * never set `players.local.avatar`). Simulation code that used to read
   * `game.player` reads this instead, so an enemy on a server, where
   * `game.player` is null and every knight belongs to someone, still has
   * someone to hunt.
   */
  get avatars(): Entity[] {
    const game = this.game;
    const out: Entity[] = [];
    let claimed = false;
    for (const player of this.map.values()) {
      const avatar = player.avatar;
      if (!avatar) continue;
      claimed = true;
      if (!avatar.dead && game.entities.has(avatar)) out.push(avatar);
    }
    if (!claimed && game.player && !game.player.dead && game.entities.has(game.player)) out.push(game.player);
    return out;
  }

  /** Whether an entity is one of the `avatars`. */
  isAvatar(entity: Entity | null | undefined): boolean {
    return !!entity && this.avatars.includes(entity);
  }

  /**
   * The living avatar nearest a point, within `range`, or null. Ties go to
   * the player with the lower id, so a server and a replay agree.
   */
  nearestAvatar(position: { x: number; y: number }, range = Infinity): Entity | null {
    let best: Entity | null = null;
    let bestDistance = range;
    for (const avatar of this.avatars) {
      const distance = Math.hypot(avatar.position.x - position.x, avatar.position.y - position.y);
      const closer = distance < bestDistance
        || (distance === bestDistance && best && String(avatar.playerId) < String(best.playerId));
      if (closer) {
        best = avatar;
        bestDistance = distance;
      }
    }
    return best;
  }

  /** Install the game's intents. Every current and future player gets a queue. */
  useIntents(intentSet: IntentSet | null): void {
    this.intentSet = intentSet;
    for (const player of this.map.values()) player.intents = intentSet ? this.#queueFor(intentSet, player.meter) : null;
  }

  /** Take every player's snapshot for this tick. */
  sample(): void {
    for (const player of this.map.values()) player.sample();
  }

  /**
   * The order intents apply in on `tick`: players by id, starting from the
   * one whose turn it is. A fixed order would hand every same-tick contest
   * to the lowest id.
   */
  turnOrder(tick: number): Player[] {
    const all = this.all;
    if (all.length < 2) return all;
    const start = tick % all.length;
    return [...all.slice(start), ...all.slice(0, start)];
  }

  /** Run the intents filed for `tick`, in turn order, then by seq. */
  applyIntents(tick: number): void {
    if (!this.intentSet) return;
    for (const player of this.turnOrder(tick)) player.applyIntents(tick);
  }

  #queueFor(intentSet: IntentSet, meter?: ViolationMeter | null): IntentQueue {
    const game = this.game;
    return new IntentQueue(intentSet, {
      clock: () => game.time.steps,
      ticksPerSecond: Math.round(1 / game.time.fixedTimestep),
      meter: meter ?? undefined
    });
  }
}
