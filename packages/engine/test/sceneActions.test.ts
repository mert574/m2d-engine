import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { SCENE_VERSION } from '../src/core/sceneLoader.ts';
import { createCanvasElement, installWindowStub, displayCanvas, stubDocumentListeners } from '../src/testing/environment.ts';
import { RecordingRenderer } from '../src/testing/recordingRenderer.ts';
import { M2D } from '../src/core/m2d.ts';
import { Scene } from '../src/core/scene.ts';
import { SpriteSheet } from '../src/core/spriteSheet.ts';
import { SettingsMenu } from '../src/core/ui/settingsMenu.ts';
import type { SceneConfig } from '../src/core/scene.ts';
import type { ButtonProperties, UIElementConfig } from '../src/core/sceneSchema.ts';
import type { UIButton } from '../src/core/ui/button.ts';
import type { UIText } from '../src/core/ui/text.ts';
import type { TextureSource } from '../src/core/renderers/baseRenderer.ts';

/** A button a test presses by hand, with no routed event. */
type PressedButton = UIButton & { onClick(): void };
type ButtonElement = Extract<UIElementConfig, { type: 'button' }>;
type TextElement = Extract<UIElementConfig, { type: 'text' }>;
type SwitchTo = M2D['sceneManager']['switchTo'];

/**
 * Scene setup behaviour: what scene JSON produces, driven through a real M2D.
 *
 * Buttons used to be able to do exactly one thing — switch scenes — which is
 * how the platformer's Settings button shipped pointing at a scene that does
 * not exist, failing as an unhandled rejection inside a click handler.
 * Buttons now also take an `"action"`: `'settings'` opens the mounted
 * settings menu, anything else goes to the scene config's `onAction` hook,
 * and a bad scene switch logs instead of exploding silently.
 */

/** A UI scene holding one button with the given properties, set up for clicking. */
async function sceneWithButton(game: M2D, properties: Partial<ButtonProperties>, config: Partial<SceneConfig> = {}) {
  const scene = new Scene(game, {
    type: 'ui',
    elements: [{ type: 'button', id: 'button', x: 640, y: 360, properties: { text: 'Button', ...properties } }],
    ...config
  });
  await scene.setupUIScene();
  const button = scene.ui.children.find(el => (el as UIButton).text === 'Button') as PressedButton;
  return { scene, button };
}

describe('scene button actions', () => {
  let game: M2D;

  /** A game whose project offers a choice of car. */
  const gameWithChoices = () => new M2D(displayCanvas(1280, 720), {
    width: 1280, height: 720, renderer: new RecordingRenderer(),
    choices: { car: { values: ['tourer', 'sprint', 'slider'], initial: 'tourer' } }
  });

  beforeAll(stubDocumentListeners);

  beforeEach(() => {
    installWindowStub();
    game = new M2D(displayCanvas(1280, 720), {
      width: 1280, height: 720, renderer: new RecordingRenderer()
    });
  });

  it("opens the mounted settings menu for action: 'settings'", async () => {
    const menu = new SettingsMenu(game);
    const { button } = await sceneWithButton(game, { action: 'settings' });

    button.onClick();

    expect(menu.isOpen).toBe(true);
  });

  it("warns instead of crashing when action: 'settings' has no menu", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { button } = await sceneWithButton(game, { action: 'settings' });

    expect(() => button.onClick()).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no SettingsMenu mounted'));
    warn.mockRestore();
  });

  it('hands any other action to the scene config onAction hook', async () => {
    const onAction = vi.fn();
    const { button } = await sceneWithButton(game, { action: 'credits' }, { onAction });

    button.onClick();

    expect(onAction).toHaveBeenCalledWith('credits');
  });

  it('records a choice before it switches, and the player\'s state carries it', async () => {
    game = gameWithChoices();
    game.sceneManager.switchTo = vi.fn(async () => {}) as unknown as SwitchTo;
    const { button } = await sceneWithButton(game, { set: { choice: 'car', value: 'sprint' }, onClick: 'mainMenu' });

    button.onClick();

    expect(game.choices.get('car')).toBe('sprint');
    expect(game.players.local.state.car).toBe('sprint');
    expect(game.sceneManager.switchTo).toHaveBeenCalledWith('mainMenu');
  });

  it('opens a menu of choices on the line in force', async () => {
    game = gameWithChoices();
    game.choices.set('car', 'slider');
    const line = (id: string, value: string) => ({ type: 'menuItem', id, x: 640, y: 300, properties: { text: id, set: { choice: 'car', value }, onClick: 'mainMenu' } });
    game.sceneManager.addScene('mainMenu', { fetch: async () => ({ version: SCENE_VERSION, type: 'ui', name: 'mainMenu', elements: [] }) });
    game.sceneManager.addScene('garage', { fetch: async () => ({
      version: SCENE_VERSION, type: 'ui', name: 'garage',
      elements: [line('tourer', 'tourer'), line('sprint', 'sprint'), line('slider', 'slider')]
    }) });
    await game.sceneManager.switchTo('garage');
    const scene = game.sceneManager.getCurrentScene()!;
    expect(scene.focus!.focused).toBe(scene.uiById!.get('slider'));

    // What the player has, not what they asked for: online the state is the
    // server's, and the menu opens on that.
    game.players.local.state.car = 'sprint';
    await game.sceneManager.switchTo('mainMenu');
    await game.sceneManager.switchTo('garage');
    const again = game.sceneManager.getCurrentScene()!;
    expect(again.focus!.focused).toBe(again.uiById!.get('sprint'));
  });

  it('still switches scenes through onClick', async () => {
    game.sceneManager.switchTo = vi.fn(async () => {}) as unknown as SwitchTo;
    const { button } = await sceneWithButton(game, { onClick: 'level1' });

    button.onClick();

    expect(game.sceneManager.switchTo).toHaveBeenCalledWith('level1');
  });

  it('logs a missing scene instead of an unhandled rejection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { button } = await sceneWithButton(game, { onClick: 'no-such-scene' });

    button.onClick();
    // The rejection is consumed asynchronously; give it a microtask.
    await Promise.resolve().then(() => {});
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("cannot switch to scene 'no-such-scene'"),
      expect.any(Error)
    );
    error.mockRestore();
  });

  it('prefers action over onClick when both are present', async () => {
    const menu = new SettingsMenu(game);
    game.sceneManager.switchTo = vi.fn(async () => {}) as unknown as SwitchTo;
    const { button } = await sceneWithButton(game, { action: 'settings', onClick: 'level1' });

    button.onClick();

    expect(menu.isOpen).toBe(true);
    expect(game.sceneManager.switchTo).not.toHaveBeenCalled();
  });

  describe('background layer', () => {
    it('tiles the world size, not the display', () => {
      // worldWidth/worldHeight in world units; the display is deliberately a
      // different size so a viewport-derived count would give itself away.
      const worldGame = new M2D(displayCanvas(1280, 720), {
        width: 1280, height: 720, worldWidth: 1600, worldHeight: 1200,
        renderer: new RecordingRenderer()
      });
      const scene = new Scene(worldGame, {
        type: 'level',
        assets: { spritesheets: { tiles: { url: 'bg.png', frameWidth: 32, frameHeight: 32 } } }
      });
      scene.spriteSheets.set('tiles', new SpriteSheet({ width: 32, height: 32 } as TextureSource, 32, 32, worldGame));

      scene.setupBackground({ spritesheet: 'tiles' });

      const [name, layer] = worldGame.layers.layers[0]!;
      expect(name).toBe('background');
      // ceil(1600/32) x ceil(1200/32). This used to read the nonexistent
      // `game.width`, so the counts were NaN and the layer came out empty.
      expect(layer.tiles).toHaveLength(50 * 38);

      // Tiles live at fixed world coordinates, covering the far corner too.
      const last = layer.tiles[layer.tiles.length - 1]!.pos;
      expect(last).toEqual({ x: 49 * 32, y: 37 * 32 });
    });
  });
});

describe('scene switching', () => {
  it('reports loading until the new scene has finished setting up', async () => {
    installWindowStub();
    const game = new M2D(displayCanvas(640, 360), { width: 640, height: 360, renderer: new RecordingRenderer() });
    let sawLoadingDuringSetup: boolean | null = null;
    game.sceneManager.addScene('a', {
      fetch: async () => ({ version: SCENE_VERSION, name: 'a', type: 'level', world: { projection: 'isometric' }, prefabs: {}, layers: [] }),
      onEnter() { sawLoadingDuringSetup = game.sceneManager.loading; }
    });
    const pending = game.sceneManager.switchTo('a');
    expect(game.sceneManager.loading).toBe(true);
    await pending;
    expect(sawLoadingDuringSetup).toBe(true);
    expect(game.sceneManager.loading).toBe(false);
    expect(game.projection?.type).toBe('isometric');
  });
});

describe('UI scene element map and rebuild (E9)', () => {
  beforeAll(stubDocumentListeners);

  it('finds a built element by its document id, and rebuilds in place in edit mode', async () => {
    installWindowStub();
    const game = new M2D(displayCanvas(1280, 720), {
      width: 1280, height: 720, renderer: new RecordingRenderer(), editMode: true
    });
    const scene = new Scene(game, {
      type: 'ui', name: 'menu',
      elements: [
        { type: 'text', id: 'title', x: 0, y: -120, anchor: 'center', properties: { text: 'EMBER' } },
        { type: 'button', id: 'start', x: 0, y: 40, anchor: 'center', properties: { text: 'Start', action: 'start' } }
      ]
    });
    await scene.setupUIScene();
    expect([...scene.uiById!.keys()]).toEqual(['title', 'start']);
    expect((scene.uiById!.get('start') as UIButton).text).toBe('Start');

    // The editor moved the button and renamed the title; the view follows.
    (scene.config.elements![1] as ButtonElement).x = 50;
    (scene.config.elements![0] as TextElement).properties!.text = 'VALLEY';
    scene.rebuildUIScene();
    expect(scene.uiById!.get('start')!.offsetX).toBe(50);
    expect((scene.uiById!.get('title') as UIText).text).toBe('VALLEY');
    expect(scene.ui.children).toHaveLength(2);
  });

  it('refuses the rebuild outside edit mode', async () => {
    installWindowStub();
    const game = new M2D(displayCanvas(640, 480), { width: 640, height: 480, renderer: new RecordingRenderer() });
    const scene = new Scene(game, { type: 'ui', name: 'menu', elements: [] });
    await scene.setupUIScene();
    expect(() => scene.rebuildUIScene()).toThrow(/edit-mode/);
  });
});

describe('a JSON menu is navigable from the keyboard (E9)', () => {
  beforeAll(stubDocumentListeners);

  async function menuGame() {
    installWindowStub();
    const game = new M2D(displayCanvas(1280, 720), { width: 1280, height: 720, renderer: new RecordingRenderer() });
    const clicked: string[] = [];
    game.sceneManager.addScene('level', { fetch: async () => ({}) });
    game.sceneManager.addScene('menu', {
      fetch: async () => ({
        version: SCENE_VERSION, type: 'ui', name: 'menu',
        elements: [
          { type: 'text', id: 'title', x: 0, y: -120, anchor: 'center', properties: { text: 'MENU' } },
          { type: 'button', id: 'start', x: 0, y: -20, anchor: 'center', properties: { text: 'Start', action: 'start' } },
          { type: 'button', id: 'settings', x: 0, y: 40, anchor: 'center', properties: { text: 'Settings', action: 'settings' } }
        ]
      }),
      onAction: (action) => clicked.push(action)
    });
    await game.sceneManager.switchTo('menu');
    const press = (code: string, extra = {}) => {
      game.input.push({ kind: 'keydown', code, key: code, time: 1000, ...extra });
      game.input.beginFrame(1000);
      game.input.endFrame();
    };
    return { game, scene: game.sceneManager.getCurrentScene()!, clicked, press };
  }

  it('focuses the first control on entry, moves with the arrows and Tab, and activates with Enter', async () => {
    const { scene, clicked, press } = await menuGame();
    expect(scene.focus!.focused).toBe(scene.uiById!.get('start'));
    press('ArrowDown');
    expect(scene.focus!.focused).toBe(scene.uiById!.get('settings'));
    press('ArrowUp');
    expect(scene.focus!.focused).toBe(scene.uiById!.get('start'));
    press('Tab');
    expect(scene.focus!.focused).toBe(scene.uiById!.get('settings'));
    press('Enter');
    expect(clicked).toEqual(['settings']);
  });

  it('lets the focus go with the scene', async () => {
    const { game, scene } = await menuGame();
    scene.unload();
    expect(scene.focus).toBeNull();
    game.input.push({ kind: 'keydown', code: 'Tab', key: 'Tab', time: 1000 });
    expect(() => { game.input.beginFrame(1000); game.input.endFrame(); }).not.toThrow();
  });
});
