import { featuresKey } from '../shaderFeatures.ts';

/**
 * Pipelines built from a shader with some features cut out, for the switches
 * that price them. The default is built with the renderer; a variant is
 * compiled the first time its set of features is asked for, without
 * blocking the frame: until it is ready, frames keep the pipelines they had.
 */
export class PipelineVariants<T> {
  #build: (off: readonly string[]) => Promise<T>;
  #ready = new Map<string, T>();
  #pending = new Map<string, Promise<T>>();
  #last: T;

  constructor(base: T, build: (off: readonly string[]) => Promise<T>) {
    this.#build = build;
    this.#ready.set('', base);
    this.#last = base;
  }

  /** The variant without `off` if it is compiled, else the one in use, after starting its compile. */
  pick(off: readonly string[]): T {
    const key = featuresKey(off);
    const ready = this.#ready.get(key);
    if (ready) return this.#last = ready;
    void this.ready(off).catch(() => {});
    return this.#last;
  }

  /** Resolves once the variant without `off` is compiled. */
  ready(off: readonly string[]): Promise<void> {
    const key = featuresKey(off);
    if (this.#ready.has(key)) return Promise.resolve();
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.#build(off);
      this.#pending.set(key, pending);
      pending.then((built) => this.#ready.set(key, built), () => {}).finally(() => this.#pending.delete(key));
    }
    return pending.then(() => {});
  }

  /** Variants compiled, the default included. */
  get compiled(): number {
    return this.#ready.size;
  }
}
