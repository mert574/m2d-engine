/**
 * How a screen arrives and leaves.
 *
 * A transition is a pair of functions: one that sets a screen's starting
 * state and animates it to rest, one that animates it away. Both are handed
 * the screen and the motion manager and return the tween to wait on.
 *
 * They are kept out of `UIScreen` because the choice is editorial, not
 * structural — the same pause menu might slide up in one game and scale in
 * another — and out of the motion system because motion should not know
 * what a screen is.
 *
 * ## What they animate
 *
 * Only `opacity`, `offsetY`/`offsetX` and `scale`, all of which `drawTree`
 * already applies to a whole subtree. That is deliberate: a transition never
 * touches the contents, so a screen full of a layout the author arranged
 * keeps its arrangement while moving as one piece.
 *
 * The *resting* values are the truth. An entrance animates **from** an
 * offset back to wherever the layout put things, so adding a transition can
 * never shift where a screen ends up.
 */

import type { MotionManager, Tween } from './motion.ts';
import type { Easing, Theme } from './theme.ts';
import type { UIElement } from './uiElement.ts';

/** How long and along which curve each half of a transition runs. */
export interface TransitionTiming {
  duration: number;
  exitDuration: number;
  enterEasing?: Easing;
  exitEasing?: Easing;
}

/** One half of a transition: animates the screen, or returns null for an instant change. */
export type TransitionStep = (screen: UIElement, motion: MotionManager, timing: TransitionTiming) => Tween | null;

/** How a screen arrives and leaves. */
export interface Transition {
  enter: TransitionStep;
  exit: TransitionStep;
}

/** A transition as a screen names it: a built-in, a pair of its own, or none. */
export type TransitionInput = string | Partial<Transition> | null | undefined;

/** Distance a sliding screen travels, in UI units. */
const SLIDE_DISTANCE = 48;

/** How much a scaling screen starts or ends away from its true size. */
const SCALE_AMOUNT = 0.96;

/**
 * Built-in transitions, by name.
 *
 * Each is `{ enter(screen, motion, options), exit(screen, motion, options) }`
 * returning a tween, or `null` for an instant change.
 */
export const TRANSITIONS = Object.freeze({
  none: {
    enter: () => null,
    exit: () => null
  },

  fade: {
    enter: (screen, motion, o) => motion.from(screen, { opacity: 0 }, {
      duration: o.duration, easing: o.enterEasing
    }),
    exit: (screen, motion, o) => motion.to(screen, { opacity: 0 }, {
      duration: o.exitDuration, easing: o.exitEasing
    })
  },

  'slide-up': {
    enter: (screen, motion, o) => motion.from(screen, {
      opacity: 0, offsetY: screen.offsetY + SLIDE_DISTANCE
    }, { duration: o.duration, easing: o.enterEasing }),
    exit: (screen, motion, o) => motion.to(screen, {
      opacity: 0, offsetY: screen.offsetY + SLIDE_DISTANCE
    }, { duration: o.exitDuration, easing: o.exitEasing })
  },

  'slide-down': {
    enter: (screen, motion, o) => motion.from(screen, {
      opacity: 0, offsetY: screen.offsetY - SLIDE_DISTANCE
    }, { duration: o.duration, easing: o.enterEasing }),
    exit: (screen, motion, o) => motion.to(screen, {
      opacity: 0, offsetY: screen.offsetY - SLIDE_DISTANCE
    }, { duration: o.exitDuration, easing: o.exitEasing })
  },

  scale: {
    enter: (screen, motion, o) => motion.from(screen, {
      opacity: 0, scaleX: SCALE_AMOUNT, scaleY: SCALE_AMOUNT
    }, { duration: o.duration, easing: o.enterEasing }),
    exit: (screen, motion, o) => motion.to(screen, {
      opacity: 0, scaleX: SCALE_AMOUNT, scaleY: SCALE_AMOUNT
    }, { duration: o.exitDuration, easing: o.exitEasing })
  }
} satisfies Record<string, Transition>);

/**
 * Resolve a transition to run.
 *
 * @param transition - A name from `TRANSITIONS`, a custom `{enter, exit}` pair, or null for none
 */
export function resolveTransition(transition: TransitionInput): Transition {
  if (!transition) return TRANSITIONS.none;
  if (typeof transition === 'string') {
    return (TRANSITIONS as Readonly<Record<string, Transition | undefined>>)[transition] ?? TRANSITIONS.none;
  }
  return {
    enter: transition.enter ?? TRANSITIONS.none.enter,
    exit: transition.exit ?? TRANSITIONS.none.exit
  };
}

/**
 * Timing for a transition, filled in from the theme.
 *
 * Entering decelerates and leaving accelerates, which is the convention
 * every platform's motion guidance lands on: arriving things settle, leaving
 * things get out of the way. Exits are shorter than entrances for the same
 * reason — waiting for a menu you have already dismissed feels broken.
 */
export function transitionTiming(theme: Theme | null, options: Partial<TransitionTiming> = {}): TransitionTiming {
  const seconds = (path: string) => theme?.get(path) as number | undefined;
  const easing = (path: string) => theme?.get(path) as Easing | undefined;
  return {
    duration: options.duration ?? seconds('motion.duration.normal') ?? 0.22,
    exitDuration: options.exitDuration ?? options.duration
      ?? seconds('motion.duration.fast') ?? 0.12,
    enterEasing: options.enterEasing ?? easing('motion.easing.decelerate'),
    exitEasing: options.exitEasing ?? easing('motion.easing.accelerate')
  };
}
