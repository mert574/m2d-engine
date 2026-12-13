import { Scene } from './scene.ts';
import { SceneLoader } from './sceneLoader.ts';
import type { M2D } from './m2d.js';
import type { SceneHooks } from './scene.ts';

/** A scene as a game registers it: where its JSON comes from, and its hooks. */
export interface SceneSource extends SceneHooks {
  /** The scene's parsed JSON. */
  fetch(): unknown;
}

export class SceneManager {
  game: M2D;
  /** Scenes loaded once already, by name. */
  scenes: Map<string, Scene>;
  currentScene: Scene | null;
  loader: SceneLoader;
  /** Scenes registered and not yet loaded. */
  scenesToLoad: Array<{ name: string; scene: SceneSource }>;
  loading: boolean;

  constructor(game: M2D) {
    this.game = game;
    this.scenes = new Map();
    this.currentScene = null;
    this.loader = new SceneLoader(game);
    this.scenesToLoad = [];
    this.loading = true;
  }

  addScene(name: string, scene: SceneSource): void {
    this.scenesToLoad.push({ name, scene });
  }

  async loadScene(sceneConfig: SceneSource, sceneName: string): Promise<Scene> {
    this.loading = true;
    try {
      const fetched = await sceneConfig.fetch();
      if (!fetched) {
        console.error('Failed to load scene', sceneConfig);
        throw new Error('Failed to load scene');
      }

      // Validate and apply defaults before anything tries to build the scene,
      // so a bad reference names itself instead of surfacing as a half-built
      // level. Throws SceneValidationError; see sceneLoader.ts. The scenes
      // this one instances are fetched first, so the loader can compose
      // them in.
      const scenes = await this.#fetchInstanced(fetched);
      const loadedScene = this.loader.load(fetched, sceneName, { scenes });

      // Keep registered hooks, including the platformer's music transitions.
      const scene = new Scene(this.game, { ...sceneConfig, ...loadedScene });
      this.scenes.set(sceneName, scene);
      this.scenesToLoad = this.scenesToLoad.filter(s => s.name !== sceneName);

      return scene;
    } catch (error) {
      console.error('Error loading scene:', error);
      throw error;
    } finally {
      this.loading = false;
    }
  }

  /**
   * Make a scene current: unload the old one, load the new one.
   *
   * `loading` stays set until the new scene has finished `load()`, which
   * includes its asset fetch and `setupScene`. The engine draws its loading
   * message while the flag is set, so no frame can run the new scene's
   * hooks against a world that is not built yet (the projection unset, the
   * entities absent) — which is what a scene's `onDrawBackground` would
   * otherwise see for the first frame or two.
   */
  switchTo(sceneName: string): Promise<Scene> {
    // Requested from inside a tick (a collision handler, a game-time timer,
    // `onFixedUpdate`): that tick finishes against the scene it started in,
    // no further tick runs this frame, and the switch begins after the
    // frame. The first request in a tick wins.
    if (this.game.time?.inStep) {
      if (this.#deferred) return this.#deferred;
      this.loading = true;
      this.#deferred = Promise.resolve().then(() => {
        this.#deferred = null;
        return this.#run(() => this.#switch(sceneName));
      });
      return this.#deferred;
    }
    // A UI scene's way out (its exit effects) plays first, while it still
    // draws: the loading flag would hide it. A request made while it plays
    // joins it, and the last one asked for is where the switch goes.
    this.#next = sceneName;
    if (this.#leaving) return this.#leaving;
    const exit = this.currentScene?.leave();
    if (!exit) return this.#run(() => this.#switch(sceneName));
    const go = () => {
      this.#leaving = null;
      return this.#run(() => this.#switch(this.#next!));
    };
    // A way out that fails still goes: the switch must never wedge.
    const leaving = exit.then(go, go);
    this.#leaving = leaving;
    return leaving;
  }

  #leaving: Promise<Scene> | null = null;
  #next: string | null = null;

  /**
   * Run the current scene's `load()` again, under the same loading flag as
   * a switch, so no tick or frame sees the world half rebuilt. The game-over
   * restart uses this after `game.reset()`.
   */
  reload(): Promise<Scene | null> {
    const scene = this.currentScene;
    if (!scene) return Promise.resolve(null);
    return this.#run(async () => {
      await scene.load();
      return scene;
    });
  }

  #deferred: Promise<Scene> | null = null;

  async #run<T>(work: () => Promise<T>): Promise<T> {
    this.loading = true;
    try {
      return await work();
    } finally {
      this.loading = false;
      // A new scene is a new picture; edit mode should not wait for its
      // idle frame to show it.
      this.game.invalidate?.();
    }
  }

  async #switch(sceneName: string): Promise<Scene> {
    let scene = this.scenes.get(sceneName);
    if (!scene) {
      const sceneToLoad = this.scenesToLoad.find(s => s.name === sceneName);
      if (!sceneToLoad) {
        throw new Error(`Scene ${sceneName} not found`);
      }
      scene = await this.loadScene(sceneToLoad.scene, sceneName);
      this.loading = true;
    }
    if (this.currentScene) {
      this.currentScene.unload();
    }

    this.currentScene = scene;
    await scene.load();

    return scene;
  }

  /**
   * The raw documents of every scene `data` instances (`layers[].scenes`),
   * and of what those instance in turn, by name — what the loader composes
   * from. Always the registered `fetch`, never a loaded scene's config: a
   * loaded config is already composed, and composing it again would nest
   * its ids twice. A name that is not registered is left to the loader,
   * which reports it against the field.
   */
  async #fetchInstanced(data: unknown, found: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const { layers } = (data ?? {}) as { layers?: Array<{ scenes?: Array<{ scene?: unknown } | null> } | null> };
    for (const layer of Array.isArray(layers) ? layers : []) {
      for (const instance of Array.isArray(layer?.scenes) ? layer.scenes : []) {
        const name = instance?.scene;
        if (typeof name !== 'string' || name in found) continue;
        const entry: Partial<SceneSource> | undefined = this.scenes.get(name)?.config ?? this.scenesToLoad.find((s) => s.name === name)?.scene;
        if (!entry?.fetch) continue;
        const raw = await entry.fetch();
        if (!raw) continue;
        found[name] = raw;
        await this.#fetchInstanced(raw, found);
      }
    }
    return found;
  }

  getCurrentScene(): Scene | null {
    return this.currentScene;
  }

  /** Whether a scene is registered, loaded or not. */
  has(sceneName: string): boolean {
    return this.scenes.has(sceneName) || this.scenesToLoad.some((s) => s.name === sceneName);
  }
}
