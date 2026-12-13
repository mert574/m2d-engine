/**
 * Tweens for UI.
 *
 * ## Why the UI needs its own driver
 *
 * Entities move because physics moves them. UI does not: a panel sliding in,
 * a button settling after a press and a menu fading out are all *authored*
 * motion over wall-clock time. Without somewhere to put it, every component
 * grows its own timer and its own easing, and the engine ends up with five
 * slightly different ideas of what 200 milliseconds feels like.
 *
 * This is the one place that interpolates, and the theme is the one place
 * that decides how long and with what curve (`$motion.duration.*`,
 * `$motion.easing.*`), so a game can change the feel of every transition at
 * once.
 *
 * ## It runs while the game is paused
 *
 * `game.motion` is ticked from the engine loop outside the `paused` gate,
 * for the same reason the UI tree is: the pause menu animating itself in is
 * the thing the player is looking at, and freezing it along with the
 * simulation is what makes a pause look like a hang.
 *
 * ## One tween per property
 *
 * Starting a tween on a property that is already animating cancels the
 * earlier one *for that property only*. Two animations fighting over the
 * same number is never what anyone wants — a menu told to fade out while it
 * is still fading in should reverse, not flicker — while a tween on
 * `opacity` has no quarrel with one on `offsetY`.
 */

import type { Easing } from './theme.ts';
import type { M2D } from '../m2d.js';

/** Properties by name, to where they start or end. */
export type MotionValues = Record<string, number>;

/** How an animation runs. A duration may be seconds or a motion token. */
export interface MotionOptions<T extends object = object> {
  /** Default `'$motion.duration.normal'`. */
  duration?: number | string;
  /** Default `0`. */
  delay?: number | string;
  /** A curve, or a motion token naming one. Default `'$motion.easing.standard'`. */
  easing?: Easing | string;
  /** Starting values; the target's current ones by default. */
  from?: MotionValues;
  onUpdate?: (progress: number, target: T) => void;
  onComplete?: (target: T) => void;
}

/** `MotionOptions` for the same animation across several targets. */
export interface StaggerOptions<T extends object = object> extends MotionOptions<T> {
  /** Delay added per target. Default `'$motion.duration.fast'`. */
  stagger?: number | string;
  /** Default `'forward'`. */
  order?: 'forward' | 'reverse';
}

/** A tween's options once the manager has resolved every token. */
interface TweenOptions extends MotionOptions {
  duration?: number;
  delay?: number;
  easing?: Easing;
}

/** An object whose numeric properties are animated by name. */
const valuesOf = (target: object) => target as Record<string, unknown>;

/** Tweening a property that is not a finite number is a no-op, loudly. */
function readNumber(target: object, property: string): number | null {
  const value = valuesOf(target)[property];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * One animation: a set of properties on one object, over one duration.
 *
 * Created by `MotionManager`; not constructed directly.
 */
export class Tween implements PromiseLike<void> {
  manager: MotionManager;
  target: object;
  tracks: Array<{ property: string; from: number; to: number }>;
  duration: number;
  delay: number;
  easing: Easing;
  onUpdate: ((progress: number, target: object) => void) | null;
  onComplete: ((target: object) => void) | null;
  elapsed: number;
  done: boolean;
  cancelled: boolean;
  /**
   * Resolves when the tween finishes or is cancelled.
   *
   * Deliberately resolved with nothing. A tween is itself *thenable*, so
   * resolving this with `this` would make the promise adopt the tween's
   * own `then`, which returns this same promise — it would never settle.
   */
  finished: Promise<void>;

  constructor(manager: MotionManager, target: object, properties: MotionValues, options: TweenOptions = {}) {
    this.manager = manager;
    this.target = target;
    this.tracks = [];
    this.duration = options.duration ?? 0;
    this.delay = options.delay ?? 0;
    this.easing = options.easing ?? ((t) => t);
    this.onUpdate = options.onUpdate ?? null;
    this.onComplete = options.onComplete ?? null;

    this.elapsed = 0;
    this.done = false;
    this.cancelled = false;

    for (const [property, to] of Object.entries(properties)) {
      const from = options.from?.[property] ?? readNumber(target, property);
      if (from === null) {
        console.warn(`M2D motion: '${property}' is not a number on the target; skipping`);
        continue;
      }
      this.tracks.push({ property, from, to });
      // Applied now, not on the first update. An entrance that waited a
      // frame would show one frame of the final state before jumping back
      // to the start of its own animation.
      valuesOf(target)[property] = from;
    }

    this.finished = new Promise<void>((resolve) => { this.#settle = resolve; });
  }

  #settle!: () => void;

  /** Property names this tween writes. */
  get properties(): string[] {
    return this.tracks.map((track) => track.property);
  }

  /**
   * Advance by one frame.
   *
   * @param deltaTime - Seconds
   * @returns Whether the tween is still running
   */
  update(deltaTime: number): boolean {
    if (this.done) return false;

    if (this.delay > 0) {
      this.delay -= deltaTime;
      if (this.delay > 0) return true;
      // Spend whatever of this frame was left after the delay ran out, so a
      // staggered sequence does not quantise to frame boundaries.
      deltaTime = -this.delay;
      this.delay = 0;
    }

    this.elapsed += deltaTime;
    const linear = this.duration > 0 ? Math.min(1, this.elapsed / this.duration) : 1;
    const eased = this.easing(linear);

    for (const { property, from, to } of this.tracks) {
      valuesOf(this.target)[property] = from + (to - from) * eased;
    }
    this.onUpdate?.(eased, this.target);

    if (linear < 1) return true;
    this.#complete();
    return false;
  }

  /** Jump to the end and run the completion callback. */
  finish(): this {
    if (this.done) return this;
    for (const { property, to } of this.tracks) valuesOf(this.target)[property] = to;
    this.#complete();
    return this;
  }

  /** Stop where it is. The completion callback does not run. */
  cancel(): this {
    if (this.done) return this;
    this.done = true;
    this.cancelled = true;
    this.manager?.forget(this);
    this.#settle();
    return this;
  }

  #complete(): void {
    this.done = true;
    this.manager?.forget(this);
    this.onComplete?.(this.target);
    this.#settle();
  }

  /**
   * Add a callback to run the instant this tween completes.
   *
   * Synchronous, unlike `then`: anything that has to be true before the
   * next line of the same frame — a screen marking itself open, a stack
   * detaching it — cannot wait for a microtask.
   */
  whenComplete(callback: (target: object) => void): this {
    const prior = this.onComplete;
    this.onComplete = (target) => {
      prior?.(target);
      callback(target);
    };
    return this;
  }

  /** Thenable, so a sequence of transitions can be awaited. */
  then<Fulfilled = void, Rejected = never>(
    onFulfilled?: ((value: void) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null
  ): Promise<Fulfilled | Rejected> {
    return this.finished.then(onFulfilled, onRejected);
  }
}

export class MotionManager {
  game: M2D;
  tweens: Set<Tween>;

  constructor(game: M2D) {
    this.game = game;
    this.tweens = new Set();
  }

  /** How many tweens are running. */
  get activeCount(): number {
    return this.tweens.size;
  }

  /**
   * Animate properties to new values.
   *
   * @param target - Any object with numeric properties
   * @param properties - Final values
   */
  to<T extends object>(target: T, properties: MotionValues, options: MotionOptions<T> = {}): Tween {
    const tween = new Tween(this, target, properties, {
      ...(options as MotionOptions),
      duration: this.#seconds(options.duration, '$motion.duration.normal'),
      delay: this.#seconds(options.delay, 0),
      easing: this.#easing(options.easing)
    });

    // Whatever was animating these properties loses them.
    this.cancel(target, tween.properties);

    if (tween.tracks.length === 0) {
      tween.finish();
      return tween;
    }
    this.tweens.add(tween);
    return tween;
  }

  /**
   * Animate *from* given values to wherever the target already is. The usual
   * shape of an entrance: the final layout is the truth, and the animation
   * is an offset from it that disappears.
   */
  from<T extends object>(target: T, properties: MotionValues, options: MotionOptions<T> = {}): Tween {
    const to: MotionValues = {};
    for (const property of Object.keys(properties)) {
      to[property] = readNumber(target, property) ?? 0;
    }
    return this.to(target, to, { ...options, from: properties });
  }

  /** Explicit both ends, for when the target is not already where it should end. */
  fromTo<T extends object>(target: T, from: MotionValues, to: MotionValues, options: MotionOptions<T> = {}): Tween {
    return this.to(target, to, { ...options, from });
  }

  /**
   * The same animation across many targets, each starting a little after the
   * last. A menu whose items arrive in sequence rather than all at once is
   * the cheapest thing that makes it feel considered.
   */
  stagger<T extends object>(targets: Iterable<T>, properties: MotionValues, options: StaggerOptions<T> = {}): Tween[] {
    const list = [...targets];
    if (options.order === 'reverse') list.reverse();
    const step = this.#seconds(options.stagger, '$motion.duration.fast');
    const base = this.#seconds(options.delay, 0);

    return list.map((target, index) =>
      this.to(target, properties, { ...options, delay: base + index * step }));
  }

  /**
   * Stop tweens on a target.
   *
   * @param properties - Only these; all of them if omitted
   */
  cancel(target: object, properties: string[] | null = null): void {
    for (const tween of [...this.tweens]) {
      if (tween.target !== target) continue;
      if (!properties) {
        tween.cancel();
        continue;
      }
      // Drop just the contested tracks, so an entrance animating `offsetY`
      // survives a separate fade taking over `opacity`.
      tween.tracks = tween.tracks.filter((track) => !properties.includes(track.property));
      if (tween.tracks.length === 0) tween.cancel();
    }
  }

  /** Jump every tween on a target to its end. */
  finish(target: object): void {
    for (const tween of [...this.tweens]) {
      if (tween.target === target) tween.finish();
    }
  }

  /** Whether anything is animating this target. */
  isAnimating(target: object): boolean {
    for (const tween of this.tweens) {
      if (tween.target === target) return true;
    }
    return false;
  }

  /** Internal: a tween reporting that it is over. */
  forget(tween: Tween): void {
    this.tweens.delete(tween);
  }

  /**
   * Advance every tween.
   *
   * @param deltaTime - Seconds
   */
  update(deltaTime: number): void {
    if (this.tweens.size === 0) return;
    // A snapshot: a completion callback is allowed to start the next tween.
    for (const tween of [...this.tweens]) tween.update(deltaTime);
  }

  /** Cancel everything. */
  destroy(): void {
    for (const tween of [...this.tweens]) tween.cancel();
    this.tweens.clear();
  }

  /** Resolve a duration that may be a token. */
  #seconds(value: number | string | undefined, fallback: number | string): number {
    const resolved = this.game?.theme?.resolve(value ?? fallback) ?? (value ?? fallback);
    return typeof resolved === 'number' ? resolved : 0;
  }

  /** Resolve an easing that may be a token or a function. */
  #easing(value: Easing | string | undefined): Easing {
    if (typeof value === 'function') return value;
    const resolved = this.game?.theme?.resolve(value ?? '$motion.easing.standard');
    return typeof resolved === 'function' ? resolved as Easing : ((t) => t);
  }
}
