/**
 * Console variables: the engine's tunable state, as a registry.
 *
 * ## Why a registry instead of scattered setters
 *
 * The engine already had every knob a settings screen wants — resolution,
 * aspect mode, pause, timescale, the debug overlay — but each lived as a
 * differently-shaped method or flag on a different object, so every surface
 * that wanted to show one (the settings menu, a future console, a game's own
 * options screen) had to hand-wire label, read, write and formatting per
 * knob. A cvar is that wiring done once: a **name**, a **type**, a way to
 * read, a way to write, and a description. The settings menu becomes a view
 * onto this registry, and the developer console gets every variable for
 * free, including the ones a game registers for itself.
 *
 * The idiom is Quake/Source's, and so is the naming convention: a short
 * subsystem prefix (`r_` render, `g_` game, `cl_` client/HUD) so that
 * completion over a prefix finds a family.
 *
 * ## Live values
 *
 * A cvar may *own* its value, or it may be an **accessor** over engine state
 * (`get`/`set`), so reading `r_aspect` asks the engine rather than a copy
 * that can drift. Writes go through parsing, clamping and choice-checking
 * first, so a typo in the console cannot put the engine in a state no menu
 * could have produced.
 *
 * ## Persistence
 *
 * A cvar with `persist: true` is written to localStorage on change and
 * replayed on registration, scoped by the game's `saveId` so two demos on
 * one origin do not share settings. Replay happens at register time because
 * that is the moment both the definition and the live engine exist.
 */

/** What a cvar holds. */
export type CVarValue = number | boolean | string;

/** What every kind of cvar may declare; see `CVarRegistry.register`. */
interface CVarDeclaration<T extends CVarValue> {
  /** Required unless `get` is given. */
  default?: T;
  /** Read live engine state instead of a stored value. */
  get?(): T;
  /** Write it. With `get` but no `set` the cvar is read-only. */
  set?(value: T): void;
  /** Clamp for numbers. */
  min?: number;
  /** Clamp for numbers. */
  max?: number;
  /** Allowed values for strings. */
  choices?: readonly string[];
  /** One line for `help` and `find`. */
  description?: string;
  /** Save to storage on change. Default `false`. */
  persist?: boolean;
  onChange?(value: T, previous: T): void;
}

/** A variable to register. One with no `type` is a string. */
export type CVarDefinition =
  | CVarDeclaration<number> & { type: 'number' }
  | CVarDeclaration<boolean> & { type: 'boolean' }
  | CVarDeclaration<string> & { type?: 'string' };

/** A registered variable. */
export interface CVarEntry {
  name: string;
  type: 'number' | 'boolean' | 'string';
  description: string;
  min?: number;
  max?: number;
  choices?: readonly string[];
  persist: boolean;
  onChange: NonNullable<CVarDeclaration<CVarValue>['onChange']> | null;
  get: (() => CVarValue) | null;
  /** The definition's `set`: the write into the engine. */
  setLive: NonNullable<CVarDeclaration<CVarValue>['set']> | null;
  default?: CVarValue;
  /** The value, when the variable owns it rather than reading the engine. */
  value?: CVarValue;
}

/** Coerce and validate one write. Throws with a message fit for the console. */
function parseValue(definition: CVarEntry, raw: unknown): CVarValue {
  const { type, name } = definition;

  if (type === 'number') {
    const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(value)) throw new Error(`${name}: expected a number, got '${raw}'`);
    const min = definition.min ?? -Infinity;
    const max = definition.max ?? Infinity;
    return Math.min(max, Math.max(min, value));
  }

  if (type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const text = String(raw).trim().toLowerCase();
    if (['1', 'true', 'on', 'yes'].includes(text)) return true;
    if (['0', 'false', 'off', 'no'].includes(text)) return false;
    throw new Error(`${name}: expected 0/1/on/off, got '${raw}'`);
  }

  // Strings, optionally constrained to a set of choices.
  const value = String(raw);
  if (definition.choices && !definition.choices.includes(value)) {
    throw new Error(`${name}: expected one of ${definition.choices.join(', ')}, got '${value}'`);
  }
  return value;
}

/** Where persisted values are kept: the part of `Storage` the registry uses. */
export type CVarStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface CVarRegistryOptions {
  /**
   * Scope for persisted values, so two games on one origin keep separate
   * settings. Default `''`.
   */
  saveId?: string;
  /**
   * Defaults to `localStorage` where it exists; absent (node, blocked
   * cookies) persistence is silently off.
   */
  storage?: CVarStorage | null;
}

export class CVarRegistry {
  vars: Map<string, CVarEntry>;
  saveId: string;
  storage: CVarStorage | null;

  constructor(options: CVarRegistryOptions = {}) {
    this.vars = new Map();
    this.saveId = options.saveId ?? '';
    this.storage = options.storage !== undefined ? options.storage : defaultStorage();
  }

  /**
   * Register a variable.
   *
   * @param name - e.g. `'r_aspect'`
   */
  register(name: string, definition: CVarDefinition): CVarEntry {
    if (this.vars.has(name)) throw new Error(`cvar '${name}' is already registered`);
    if (!definition.get && definition.default === undefined) {
      throw new Error(`cvar '${name}' needs a default or a getter`);
    }

    const entry: CVarEntry = {
      name,
      type: definition.type ?? 'string',
      description: definition.description ?? '',
      min: definition.min,
      max: definition.max,
      choices: definition.choices,
      persist: definition.persist ?? false,
      onChange: definition.onChange ?? null,
      get: definition.get ?? null,
      setLive: definition.set ?? null,
      default: definition.default,
      value: definition.default
    };
    this.vars.set(name, entry);

    // Replay a persisted value now, when definition and engine both exist.
    // A stored value that no longer parses (the choices changed between
    // versions) is dropped rather than left to wedge startup.
    if (entry.persist) {
      const stored = this.#load(name);
      if (stored !== null) {
        try {
          this.set(name, stored);
        } catch {
          this.#store(name, null);
        }
      }
    }
    return entry;
  }

  /** Whether a variable exists. */
  has(name: string): boolean {
    return this.vars.has(name);
  }

  /** The definition, for surfaces that render cvars (menus, completion). */
  describe(name: string): CVarEntry | null {
    return this.vars.get(name) ?? null;
  }

  /** Current value. Throws on an unknown name. */
  get(name: string): CVarValue {
    const entry = this.#entry(name);
    return entry.get ? entry.get() : entry.value!;
  }

  /**
   * Write a value, through parsing, clamping and validation. `save: false`
   * leaves what a persisted cvar has saved as it was, for a tool that
   * changes a setting and puts it back.
   *
   * @returns The value as actually stored, post-coercion
   */
  set(name: string, raw: unknown, { save = true }: { save?: boolean } = {}): CVarValue {
    const entry = this.#entry(name);
    if (entry.get && !entry.setLive) throw new Error(`${name} is read-only`);
    const previous = this.get(name);
    const value = parseValue(entry, raw);

    if (entry.setLive) entry.setLive(value);
    else entry.value = value;

    if (entry.persist && save) this.#store(name, value);
    if (value !== previous) entry.onChange?.(value, previous);
    return value;
  }

  /** Flip a boolean. */
  toggle(name: string): CVarValue {
    const entry = this.#entry(name);
    if (entry.type !== 'boolean') throw new Error(`${name} is not a boolean`);
    return this.set(name, !this.get(name));
  }

  /** Return a cvar to its default. */
  reset(name: string): CVarValue {
    const entry = this.#entry(name);
    if (entry.default === undefined) throw new Error(`${name} has no default`);
    return this.set(name, entry.default);
  }

  /**
   * Names, sorted, optionally filtered by a substring match over the name
   * and the description — which is what makes `find fps` useful without
   * knowing any prefix.
   */
  list(filter = ''): string[] {
    const needle = filter.toLowerCase();
    return [...this.vars.keys()]
      .filter((name) => {
        if (!needle) return true;
        const entry = this.vars.get(name)!;
        return name.toLowerCase().includes(needle) ||
          entry.description.toLowerCase().includes(needle);
      })
      .sort();
  }

  #entry(name: string): CVarEntry {
    const entry = this.vars.get(name);
    if (!entry) throw new Error(`unknown cvar '${name}'`);
    return entry;
  }

  #key(name: string): string {
    return `m2d:${this.saveId}:cvar:${name}`;
  }

  #store(name: string, value: CVarValue | null): void {
    try {
      if (value === null) this.storage?.removeItem(this.#key(name));
      else this.storage?.setItem(this.#key(name), JSON.stringify(value));
    } catch {
      // Quota or privacy mode: settings simply do not stick. Not worth a throw.
    }
  }

  #load(name: string): unknown {
    try {
      const raw = this.storage?.getItem(this.#key(name));
      return raw == null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    // Accessing localStorage can itself throw under blocked third-party
    // storage; a console without persistence beats a crash.
    return null;
  }
}
