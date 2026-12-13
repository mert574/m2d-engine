import { UIText, type UITextOptions } from './ui/text.ts';
import { UIButton, type UIButtonOptions } from './ui/button.ts';
import { UIMeter, type UIMeterOptions } from './ui/meter.ts';
import { UIMinimap, type MinimapMark, type UIMinimapOptions } from './ui/minimap.ts';
import { UIAbilityBar, type UIAbilityBarOptions } from './ui/abilityBar.ts';
import { UIDialogue } from './ui/dialogue.ts';
import { UIImage, type UIImageOptions } from './ui/Image.ts';
import { UIRectangle, type UIRectangleOptions } from './ui/Rectangle.ts';
import { boundEntity, readBinding } from './binding.ts';
import { fillTemplate } from './counters.ts';
import { keyLabel } from './input/actions.ts';
import type { Abilities } from '../constraints/abilities.ts';
import type { SceneCounters } from './counters.ts';
import type { Entity } from './entity.ts';
import type { RoutedEvent } from './input/router.ts';
import type { M2D } from './m2d.js';
import type { TextureSource } from './renderers/baseRenderer.ts';
import type { Scene } from './scene.ts';
import type { ButtonProperties, HudElementConfig } from './sceneSchema.ts';
import type { UIElement, UIElementOptions } from './ui/uiElement.ts';

/** Where an element's document puts it. */
export type Placement = Pick<UIElementOptions, 'x' | 'y' | 'anchor'>;

/** A HUD element of one kind. */
type Hud<K extends HudElementConfig['type']> = Extract<HudElementConfig, { type: K }>;
type PlotConfig = NonNullable<Hud<'minimap'>['plot']>[string];

interface UINoticeOptions extends UITextOptions {
  /** How long it holds before it fades. Default `2.5`. */
  seconds?: number;
}

/**
 * A level's HUD from its `hud` block: the overlay every level has drawn in
 * a hook so far — an objective line, a health meter, a notice that fades,
 * a minimap, an ability bar, a dialogue, a hint — as scene data the editor
 * shows and edits.
 *
 * Each element is one of the UI scene's kinds (`text`, `image`, `rect`)
 * or one that reads the running game: a `meter` bound to a constraint's
 * fields on an object (the player's health by default), a `notice` that
 * rules write to and that fades after a moment, a `minimap` that plots the
 * prefabs it names, an `abilityBar` over an `Abilities` constraint, and a
 * `dialogue` that `say` rules open, and a `button`, an on-screen control
 * whose `action` reaches the scene's `onAction` as a UI scene's does. A
 * text's `{name}` shows the level's counter of that name. Built in edit
 * mode too, so the editor shows the HUD over the level; a meter then
 * reads the entity's starting values.
 */

/** A text that shows for a while and fades. */
class UINotice extends UIText {
  remaining: number;
  holdFor: number;
  fade: number;

  constructor(options: UINoticeOptions = {}) {
    super(options);
    this.remaining = 0;
    this.holdFor = options.seconds ?? 2.5;
    this.fade = 0.6;
  }

  show(text: string, seconds: number = this.holdFor): void {
    this.text = text;
    this.remaining = seconds + this.fade;
    this.visible = true;
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    if (this.remaining <= 0) return;
    this.remaining -= deltaTime;
    this.opacity = Math.max(0, Math.min(1, this.remaining / this.fade));
    if (this.remaining <= 0) { this.visible = false; this.opacity = 1; }
  }
}

/** A text whose `{name}` holes show the level's counters, re-read every frame. */
class UITemplateText extends UIText {
  template: string;
  counters: SceneCounters | null;

  constructor(template: string, counters: SceneCounters | null, options: UITextOptions) {
    super({ ...options, text: fillTemplate(template, counters) });
    this.template = template;
    this.counters = counters;
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.text = fillTemplate(this.template, this.counters);
  }
}

/**
 * A minimap whose objective the scene names: looked up each frame rather
 * than once, since on a client the object may arrive after the HUD is
 * built. Without one, `target` is game code's to set.
 */
class UISceneMinimap extends UIMinimap {
  findTarget: (() => Entity | null) | null;

  constructor(game: M2D, findTarget: (() => Entity | null) | null, options: UIMinimapOptions) {
    super(game, options);
    this.findTarget = findTarget;
    if (findTarget) this.target = findTarget();
  }

  override update(deltaTime: number): void {
    if (this.findTarget) this.target = this.findTarget();
    super.update(deltaTime);
  }
}

/** A `button` element as `UIButton` takes it; what it does on a click is the scene's (`runButtonAction`). */
export function sceneButton(scene: Scene, common: Placement, properties: ButtonProperties): UIButton {
  const look = properties as Omit<UIButtonOptions, 'onClick'>;
  return new UIButton({
    ...common, width: look.width ?? 200, height: look.height ?? 44, text: look.text,
    onClick: () => scene.runButtonAction(properties),
    variant: look.variant, background: look.background, textColor: look.textColor,
    fontSize: look.fontSize, fontFamily: look.fontFamily, fontWeight: look.fontWeight, fontStyle: look.fontStyle
  });
}

export class SceneHud {
  scene: Scene;
  game: M2D;
  /** Elements by id, for rules and game code. */
  elements: Map<string, UIElement>;
  firstNotice: UINotice | null;
  firstDialogue: UIDialogue | null;

  constructor(scene: Scene, elements: HudElementConfig[] = []) {
    this.scene = scene;
    this.game = scene.game;
    this.elements = new Map();
    this.firstNotice = null;
    this.firstDialogue = null;
    for (const element of elements) this.#build(element);
  }

  #build(element: HudElementConfig): void {
    const made = this.#make(element, { x: element.x, y: element.y, anchor: element.anchor });
    if (!made) return;
    this.scene.ui.add(made);
    if (element.id) this.elements.set(element.id, made);
  }

  #make(element: HudElementConfig, common: Placement): UIElement | null {
    switch (element.type) {
      case 'text': {
        const properties = (element.properties ?? {}) as UITextOptions;
        // Every text reads its counters, so a rule may give one holes later.
        return new UITemplateText(properties.text ?? '', this.scene.counters, { ...common, ...textLook(properties) });
      }
      case 'notice': {
        const properties = (element.properties ?? {}) as UINoticeOptions;
        const made = new UINotice({
          ...common, ...textLook(properties), text: '',
          fontSize: properties.fontSize ?? '28px', fontWeight: properties.fontWeight ?? '600', align: properties.align ?? 'center', seconds: properties.seconds
        });
        made.visible = false;
        this.firstNotice ??= made;
        return made;
      }
      case 'meter': {
        const properties = (element.properties ?? {}) as MeterProperties;
        return new UIMeter(() => readBinding(this.scene, element.bind), {
          ...common, width: element.width ?? 180, height: element.height ?? 12,
          label: properties.label, color: meterColour(properties), background: properties.background
        });
      }
      case 'minimap':
        return this.#minimap(element, common);
      case 'abilityBar': {
        const properties = (element.properties ?? {}) as UIAbilityBarOptions;
        const bind = element.bind ?? {};
        const icons: Record<string, TextureSource> = {};
        for (const [ability, key] of Object.entries(element.icons ?? {})) {
          const image = this.scene.sprites.get(key);
          if (image) icons[ability] = image;
        }
        return new UIAbilityBar(() => (boundEntity(this.scene, bind.object)?.getConstraint(bind.constraint ?? 'abilities') as Abilities | null | undefined) ?? null, {
          ...placed(common), icons, slot: properties.slot, gap: properties.gap,
          ...(properties.background && { background: properties.background }),
          ...(properties.borderColor && { borderColor: properties.borderColor })
        });
      }
      case 'dialogue': {
        const properties = (element.properties ?? {}) as Omit<NonNullable<typeof element.properties>, 'background'> & { background?: string };
        const made = new UIDialogue({
          ...placed(common), width: element.width ?? 720, height: element.height ?? 128,
          charsPerSecond: properties.charsPerSecond,
          ...(properties.clock === 'game' && { clock: () => this.game.time.elapsed }),
          ...(properties.textColor && { textColor: properties.textColor }),
          ...(properties.nameColor && { nameColor: properties.nameColor }),
          ...(properties.background && { background: properties.background }),
          ...(properties.borderColor && { borderColor: properties.borderColor })
        });
        // An empty advance action: game code drives the conversation.
        made.advanceAction = properties.advance ?? 'interact';
        // The hint names the key as bound now, so a rebinding shows at once.
        Object.defineProperty(made, 'advanceHint', { get: () => this.#advanceKey(made.advanceAction || 'interact') });
        this.firstDialogue ??= made;
        return made;
      }
      case 'component': {
        const make = this.game.uiComponents.get(element.component);
        if (!make) {
          console.warn(`M2D hud: no UI component '${element.component}' is registered (game.registerUIComponent)`);
          return null;
        }
        return make(this.scene, { ...placed(common), properties: (element.properties ?? {}) as Record<string, unknown> });
      }
      case 'button':
        return sceneButton(this.scene, common, element.properties ?? {});
      case 'image': {
        const properties = (element.properties ?? {}) as ImageProperties;
        return element.sprite
          ? new UIImage({ ...common, image: this.scene.sprites.get(element.sprite), width: properties.width, height: properties.height, imageScale: properties.scale })
          : null;
      }
      case 'rect': {
        const { width, height, color } = element as RectangleLook;
        return new UIRectangle({ ...common, width, height, color, fill: element.fill ?? false, interactive: false });
      }
      default:
        return null;
    }
  }

  #minimap(element: Hud<'minimap'>, common: Placement): UISceneMinimap {
    const properties = (element.properties ?? {}) as Pick<UIMinimapOptions, 'background' | 'borderColor'>;
    const world = this.scene.config.world ?? {};
    const bounds = element.bounds ?? { width: world.width ?? this.game.options.worldWidth ?? 1000, height: world.height ?? this.game.options.worldHeight ?? 1000 };
    const plots = element.plot ?? {};
    const minimap = new UISceneMinimap(this.game, element.target ? () => boundEntity(this.scene, element.target) : null, {
      ...common, bounds, size: element.size ?? 160, background: properties.background,
      ...(properties.borderColor && { borderColor: properties.borderColor }),
      plot: (entity) => {
        const style = plots[entity.prefab!] ?? (isOtherPlayer(this.game, entity) ? plots.players : undefined);
        return style === undefined ? null : plotStyle(style, entity);
      }
    });
    return minimap;
  }

  /** The key a dialogue's hint names: its action's first key, else E. */
  #advanceKey(action: string): string {
    return keyLabel(this.game.actions?.codes(action)[0] ?? 'KeyE');
  }

  /** Show a notice: on the element named, else the first notice element. */
  notice(text: string, seconds?: number, elementId?: string): void {
    const target = ((elementId && this.elements.get(elementId)) || this.firstNotice) as (UIText & Partial<UINotice>) | null;
    if (target?.show) target.show(text, seconds);
    else if (target) target.text = text;
  }

  /** Set a text element's text by id. */
  setText(elementId: string, text: string): void {
    const target = this.elements.get(elementId) as UIText | UITemplateText | undefined;
    if (!target) return;
    if ('template' in target) target.template = text;
    target.text = fillTemplate(text, this.scene.counters);
  }

  /** Open a dialogue on these lines: the element named, else the first dialogue. */
  say(speaker: string, lines: string | string[], elementId?: string): void {
    const dialogue = ((elementId && this.elements.get(elementId)) || this.firstDialogue) as Partial<UIDialogue> | null;
    dialogue?.start?.(speaker, lines);
  }

  /**
   * The dialogues hear their advance action and a click. Presentation:
   * the scene calls it when it shows, never in edit mode.
   */
  listen(): void {
    const input = this.game.input;
    if (!input?.on) return;
    const dialogues = [...this.elements.values()].filter((element): element is UIDialogue => element instanceof UIDialogue && Boolean(element.advanceAction));
    if (!dialogues.length) return;
    const advance = (event: RoutedEvent): void => {
      const open = dialogues.find((dialogue) => dialogue.open);
      if (!open) return;
      open.advance();
      event.consume?.();
    };
    this.#off.push(input.on('keydown', (event) => {
      const open = dialogues.find((dialogue) => dialogue.open);
      if (!open || event.consumed) return;
      const codes = this.game.actions?.codes(open.advanceAction!);
      if ((codes?.length ? codes : ['KeyE']).includes(event.code!)) advance(event);
    }));
    this.#off.push(input.on('pointerdown', (event) => { if (!event.consumed) advance(event); }));
  }

  #off: Array<() => void> = [];

  unlisten(): void {
    for (const off of this.#off) off();
    this.#off = [];
  }
}

/**
 * Position for an element whose class has its own anchor default (the
 * ability bar and the dialogue sit at the bottom centre): only what the
 * scene set, so an unset anchor keeps the class's.
 */
function placed(common: Placement): Placement {
  return Object.fromEntries(Object.entries(common).filter(([, value]) => value !== undefined));
}

type MeterProperties = Omit<UIMeterOptions, 'color'> & Pick<NonNullable<Hud<'meter'>['properties']>, 'low' | 'lowBelow' | 'full'> & { color?: string };
type ImageProperties = Pick<UIImageOptions, 'width' | 'height'> & { scale?: number };
type RectangleLook = Pick<UIRectangleOptions, 'width' | 'height' | 'color'>;

/** A meter's colour: full, low, or the resting one, by how full it is. */
function meterColour(properties: MeterProperties): UIMeterOptions['color'] {
  if (!properties.low && !properties.full) return properties.color;
  return (k) => {
    if (properties.full && k >= 1) return properties.full;
    if (properties.low && k < (properties.lowBelow ?? 0.35)) return properties.low;
    return properties.color!;
  };
}

/** Whether an entity is another player's avatar, for a minimap's `players` entry. */
function isOtherPlayer(game: M2D, entity: Entity): boolean {
  return entity !== game.player && !entity.dead && game.players.isAvatar(entity);
}

/** A plot entry as `UIMinimap` draws it, with `by` read off the entity. */
function plotStyle(style: PlotConfig, entity: Entity): MinimapMark {
  if (typeof style === 'string') return { shape: 'dot', color: style, size: 3 };
  const { by, ...rest } = style;
  const base: MinimapMark = { shape: 'dot', size: 3, ...rest };
  if (!by) return base;
  const value = (entity as unknown as Record<string, unknown>)[by.property];
  return { ...base, ...(by.values?.[String(value)] ?? {}) };
}

/** A HUD text's look, as `UIText` takes it. */
function textLook(properties: UITextOptions): UITextOptions {
  return {
    color: properties.color, fontSize: properties.fontSize, fontFamily: properties.fontFamily,
    fontWeight: properties.fontWeight, fontStyle: properties.fontStyle, align: properties.align,
    letterSpacing: properties.letterSpacing, outlineColor: properties.outlineColor, outlineWidth: properties.outlineWidth
  };
}
