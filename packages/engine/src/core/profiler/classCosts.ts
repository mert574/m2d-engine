import type { Profiler, TableId } from './profiler.ts';
import type { M2D } from '../m2d.ts';
import type { Entity } from '../entity.ts';

/** The entity hook each phase runs, and what the constraints' own is called. */
const HOOKS = { tick: 'fixedUpdate', update: 'update', draw: 'draw' } as const;
export type EntityPhase = keyof typeof HOOKS;

const NOTE = 'Timing each class slows the frame. Compare these rows with each other, not with a frame recorded at level 1.';

interface PhaseTables {
  actors: TableId;
  constraints: TableId;
}

/**
 * What each class of actor and constraint costs, for `prof 2`.
 *
 * A constraint is timed by shadowing its hook for the length of the entity's
 * turn, so the entity runs the same code at every level. Time spent in a
 * constraint is not its actor's.
 */
export class ClassCosts {
  #game: M2D;
  #profiler: Profiler;
  #tables: Record<EntityPhase, PhaseTables>;
  #animatedModels: TableId;
  #names = new WeakMap<object, string>();
  /** Time in what the running call timed inside itself. */
  #innerMs = 0;

  constructor(game: M2D) {
    const { profiler } = game;
    const table = (name: string) => profiler.table(name, { unit: 'ms', note: NOTE });
    const tables = (phase: EntityPhase) => ({ actors: table(`${phase}: actors`), constraints: table(`${phase}: constraints`) });
    this.#game = game;
    this.#profiler = profiler;
    this.#tables = { tick: tables('tick'), update: tables('update'), draw: tables('draw') };
    this.#animatedModels = table('draw: animated models');
  }

  time(phase: EntityPhase, entity: Entity, turn: () => void): void {
    const restore = this.#shadowParts(phase, entity);
    try {
      this.#time(this.#tables[phase].actors, this.#actorName(entity), turn);
    } finally {
      for (const undo of restore) undo();
      this.#innerMs = 0;
    }
  }

  #shadowParts(phase: EntityPhase, entity: Entity): Array<() => void> {
    const { constraints } = this.#tables[phase];
    const restore: Array<() => void> = [];
    for (const constraint of entity.constraints.values()) {
      restore.push(this.#shadow(constraint, HOOKS[phase], constraints, this.#constraintName(constraint)));
    }
    const model = entity.mesh?.model;
    if (phase === 'draw' && entity.animator && model) {
      restore.push(this.#shadow(entity.animator, 'update', this.#animatedModels, model));
    }
    return restore;
  }

  /** Time every call to `target[method]` until the returned function is called. */
  #shadow<Method extends string>(
    target: Record<Method, (...args: never[]) => unknown>, method: Method, table: TableId, name: string
  ): () => void {
    const own = Object.getOwnPropertyDescriptor(target, method);
    const original = target[method];
    const timed = (...args: never[]) => this.#time(table, name, () => original.apply(target, args));
    Object.defineProperty(target, method, { configurable: true, writable: true, value: timed });
    return () => {
      const replacedDuringTurn = target[method] !== timed;
      if (replacedDuringTurn) return;
      if (own) Object.defineProperty(target, method, own);
      else delete (target as Partial<typeof target>)[method];
    };
  }

  #time<T>(table: TableId, name: string, work: () => T): T {
    const { clock } = this.#profiler;
    const outerMs = this.#innerMs;
    this.#innerMs = 0;
    const start = clock();
    const result = work();
    const ms = clock() - start;
    this.#profiler.addRow(table, name, ms - this.#innerMs);
    this.#innerMs = outerMs + ms;
    return result;
  }

  #actorName(entity: Entity): string {
    return this.#nameIn(this.#game.actors, entity.constructor);
  }

  #constraintName(constraint: object): string {
    return this.#nameIn(this.#game.constraintTypes, constraint.constructor);
  }

  /** What scenes call the class: a minified build renames it. */
  #nameIn(types: ReadonlyMap<string, unknown>, constructor: Function): string {
    let name = this.#names.get(constructor);
    if (name === undefined) {
      name = [...types].find(([, registered]) => registered === constructor)?.[0] ?? constructor.name;
      this.#names.set(constructor, name);
    }
    return name;
  }
}
