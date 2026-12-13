import type { Camera, CameraBounds } from './camera.ts';
import type { Entity } from './entity.ts';
import type { M2D } from './m2d.ts';
import type { Scene } from './scene.ts';
import type { RuleConfig } from './sceneSchema.ts';
import type { Timer } from './time.ts';

/**
 * A level's rules — `world.rules` — run by the scene each tick.
 *
 * A rule is a `when` and a `then`: an event the scene watches for, and the
 * actions it takes once (or every time, with `once: false`). The events:
 * the scene starting, every object of a prefab collected, the player
 * entering an object, an object (or the player, or every one of a group)
 * dying, a counter reaching a value, a named input action pressed, a
 * world event game code raised
 * (`emit`), and an event the simulation told the player (`notify`). The
 * actions: a notice, an objective line or a dialogue on the HUD, a sound,
 * unsealing a gate, removing an object, setting a field, changing a
 * counter, a scene switch or game over after a moment, turning the
 * lighting cycle, moving the camera's bounds.
 *
 * Rules chain by id: `after` waits for the named rules to have fired, and
 * `before` stops a rule once they have — a wave arming only once the one
 * before it is cleared, a sealed door saying so until it opens.
 *
 * Simulation, so it runs headless and on a server, and in play; never in
 * edit mode, where nothing moves. Presentation actions (a notice, a sound)
 * do nothing without a display. Conditions are polled rather than listened
 * for, so a rule is a pure function of the world at the tick and a replay
 * agrees.
 *
 * The one exception is `notify`. What the simulation tells a player
 * reaches that player's screen after the tick — on a client, from the
 * server — so a notify rule is heard rather than polled, runs where the
 * screen is (a client too), and may only change what is shown and heard
 * (the schema holds it to `PRESENTATION_ACTIONS`).
 */

type RuleWhen = NonNullable<RuleConfig['when']>;
type RuleAction = RuleConfig['then'][number];
type FiredRule = RuleConfig & { fired: boolean };

const UNBOUNDED: CameraBounds = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };

export class SceneRules {
  scene: Scene;
  game: M2D;
  /** Poll the rules each tick. False on a client, whose world the server simulates: only its notify rules run there. */
  simulate: boolean;
  rules: FiredRule[];
  /** The rules with an id, for after and before. */
  byId: Map<string, FiredRule>;
  started: boolean;
  /** World events already looked at, as `game.events.raised` counts them. */
  seenEvents: number;
  /** The names `emit` rules hear this tick. */
  emitted: Set<string>;

  constructor(scene: Scene, rules: RuleConfig[] = [], { simulate = true }: { simulate?: boolean } = {}) {
    this.scene = scene;
    this.game = scene.game;
    this.simulate = simulate;
    this.rules = rules.map((rule) => ({ ...rule, fired: false }));
    this.byId = new Map(this.rules.filter((rule) => rule.id).map((rule) => [rule.id!, rule]));
    this.started = false;
    this.seenEvents = this.game.events?.raised ?? 0;
    this.emitted = new Set();
    this.#off = [];
    // What the rules have done is simulation state: the fired flags and the
    // event cursor rewind with a snapshot, or a restored run would fire a
    // once-rule twice and skip the events the abandoned timeline had heard.
    this.game.trackState?.('rules', {
      save: () => ({ seenEvents: this.seenEvents, started: this.started, fired: this.rules.map((rule) => rule.fired) }),
      load: ({ seenEvents, started, fired }: { seenEvents: number; started: boolean; fired: boolean[] }) => {
        this.seenEvents = seenEvents;
        this.started = started;
        fired.forEach((value, i) => { this.rules[i]!.fired = value; });
      }
    });
  }

  /** The notify listeners, dropped by `unlisten`. */
  #off: Array<() => void>;

  /** The entity for an object id, or the player for `'player'`. */
  #entity(id?: string): Entity | null {
    if (id === 'player' || id === undefined) return this.game.player ?? null;
    return this.scene.entitiesById.get(id) ?? null;
  }

  #gone(entity: Entity | null): boolean {
    return !entity || Boolean(entity.dead) || !this.game.entities.has(entity);
  }

  /** Whether a rule's event holds at this tick. */
  #holds(when: RuleWhen): boolean {
    switch (when.event) {
      case 'start':
        return !this.started;
      case 'collected': {
        for (const entity of this.game.entities) {
          if (entity.prefab === when.prefab && !entity.dead) return false;
        }
        // Only true when there was something to collect in the first place.
        return this.scene.config.layers?.some((layer) => layer.objects?.some((object) => object.prefab === when.prefab)) ?? false;
      }
      case 'enter': {
        const target = this.#entity(when.object);
        const player = this.game.player ?? null;
        if (!target || !player || this.#gone(target) || this.#gone(player)) return false;
        for (const body of target._contacts) if (body.entity === player) return true;
        for (const body of player._contacts) if (body.entity === target) return true;
        return false;
      }
      case 'death':
        if (when.objects) return when.objects.every((id) => this.#gone(this.#entity(id)));
        return this.#gone(this.#entity(when.object));
      case 'count': {
        const value = this.scene.counters?.get(when.counter ?? '') ?? 0;
        if (typeof when.atLeast === 'number' && value < when.atLeast) return false;
        if (typeof when.atMost === 'number' && value > when.atMost) return false;
        return typeof when.atLeast === 'number' || typeof when.atMost === 'number';
      }
      case 'action':
        return this.game.actions?.pressed(when.action ?? '', this.game.input?.snapshot) ?? false;
      case 'emit':
        return this.emitted.has(when.name ?? '');
      default:
        return false;
    }
  }

  /** Whether a rule's place in its chain lets it fire now. */
  #ready(rule: FiredRule): boolean {
    const fired = (id: string) => this.byId.get(id)?.fired === true;
    return (rule.after ?? []).every(fired) && !(rule.before ?? []).some(fired);
  }

  /** One tick: fire every rule whose event holds, in order, so a chain can run through in one tick. */
  fixedUpdate(): void {
    if (!this.simulate) return;
    this.#hearEmitted();
    for (const rule of this.rules) {
      if (rule.when?.event === 'notify') continue;
      if (rule.fired && rule.once !== false) continue;
      if (!this.#ready(rule) || !this.#holds(rule.when!)) continue;
      this.#fire(rule);
    }
    this.started = true;
  }

  /** The world events raised since the last tick looked. */
  #hearEmitted(): void {
    this.emitted.clear();
    const events = this.game.events;
    if (!events) return;
    for (const name of events.since(this.seenEvents)) this.emitted.add(name);
    this.seenEvents = events.raised;
  }

  #fire(rule: FiredRule): void {
    rule.fired = true;
    for (const action of rule.then ?? []) this.#run(action);
  }

  /**
   * Hear what the simulation tells the local player, for the notify
   * rules. Presentation: the scene calls it when it shows, with a display.
   */
  listen(): void {
    const player = this.game.players?.local;
    if (!player) return;
    for (const rule of this.rules) {
      if (rule.when?.event !== 'notify') continue;
      this.#off.push(player.on(rule.when.name, () => {
        if (rule.fired && rule.once !== false) return;
        if (!this.#ready(rule)) return;
        this.#fire(rule);
      }));
    }
  }

  unlisten(): void {
    for (const off of this.#off) off();
    this.#off = [];
  }

  #run(action: RuleAction): void {
    const game = this.game;
    const after = (seconds: number | undefined, run: () => void): Timer | void =>
      (seconds ? game.time.after(seconds, run) : run());
    switch (action.do) {
      case 'notice':
        this.scene.hud?.notice(action.text, action.seconds, action.element);
        break;
      case 'objective':
        this.scene.hud?.setText(action.element ?? 'objective', action.text);
        break;
      case 'say':
        this.scene.hud?.say(action.speaker ?? '', action.lines, action.element);
        break;
      case 'sound':
        game.soundManager?.playSound(action.key);
        break;
      case 'unseal': {
        const entity = this.#entity(action.object);
        if (!entity) break;
        // The two words the demos' gates use for "closed": a Trigger's `active`, a gate's `sealed`.
        const gate = entity as Entity & { sealed?: boolean; active?: boolean; onUnseal?: () => void };
        if ('sealed' in gate) gate.sealed = false;
        if ('active' in gate) gate.active = true;
        gate.onUnseal?.();
        break;
      }
      case 'remove': {
        const entity = this.#entity(action.object);
        if (entity && !this.#gone(entity)) game.removeEntity(entity);
        break;
      }
      case 'set': {
        const entity = this.#entity(action.object);
        if (entity && typeof action.property === 'string') (entity as unknown as Record<string, unknown>)[action.property] = action.value;
        break;
      }
      case 'count': {
        const counters = this.scene.counters;
        if (!counters) break;
        if (typeof action.set === 'number') counters.set(action.counter, action.set);
        else counters.add(action.counter, action.add ?? 1);
        break;
      }
      case 'switch':
        after(action.after, () => { void game.sceneManager.switchTo(action.scene); });
        break;
      case 'gameOver':
        after(action.after, () => game.gameOver());
        break;
      case 'camera': {
        // Presentation: a headless game and a server have no view to bound.
        if (game.headless) break;
        const camera = game.camera as Camera;
        const edges = (['left', 'top', 'right', 'bottom'] as const).filter((key) => typeof action[key] === 'number');
        if (!edges.length) break;
        camera.bounds = { ...(camera.bounds ?? UNBOUNDED), ...Object.fromEntries(edges.map((key) => [key, action[key]!])) };
        break;
      }
      case 'cycle': {
        const cycle = this.scene.cycle;
        if (!cycle) break;
        if (typeof action.phase === 'number') { cycle.phase = action.phase; cycle.target = action.phase; }
        if (typeof action.target === 'number') {
          cycle.target = action.toggle && cycle.target === action.target ? 0 : action.target;
        }
        if (typeof action.ease === 'number') cycle.ease = action.ease;
        break;
      }
      default:
        break;
    }
  }
}
