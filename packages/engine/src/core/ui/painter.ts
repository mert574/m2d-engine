/**
 * The drawing surface a UI element sees.
 *
 * `UIRenderer` is the raw screen-space view over the backend: it takes
 * literal colours, literal font strings and no notion of who is drawing.
 * That is the right contract for a renderer and the wrong one for a
 * component, which would otherwise have to resolve its own theme tokens,
 * multiply in its own inherited opacity and remember the UI font on every
 * call — three things every component would get subtly differently.
 *
 * A painter sits between them and does exactly three jobs:
 *
 * 1. **Resolves tokens.** `fillStyle: '$color.accent.default'` reaches the
 *    renderer as a colour, including inside gradient stops. Literals pass
 *    through untouched, so a component is never forced through the theme.
 * 2. **Applies inherited opacity.** An element's effective alpha is the
 *    product of its own and every ancestor's. The renderer takes
 *    `globalAlpha` per draw call rather than as pushable state, so somebody
 *    has to multiply it into every call; doing it here means a component
 *    fades correctly without knowing it can be faded.
 * 3. **Supplies typographic defaults.** Text with no family set is set in
 *    the theme's UI face, not the backend's `system-ui` fallback.
 *
 * Elements reach theirs as `this.paint`. Everything else about the renderer
 * — the transform and clip stacks, `measureText`, the cursor — is forwarded
 * unchanged, so the painter never becomes a second drawing contract to
 * learn.
 */

import type {
  ArcOptions, ClipRect, ColorStop, GradientStyle, ImageOptions, LineOptions, ParticlesOptions,
  PathOptions, RectOptions, SpriteOptions, TextOptions, TextStyle, TransformOptions
} from '../renderers/baseRenderer.ts';
import type { UIRenderer } from '../renderers/uiRenderer.ts';
import type { Theme, Token } from './theme.ts';
import type { UIElement } from './uiElement.ts';

/** The fields whose renderer type has no room for a token; the rest are strings already. */
type TokenOnlyHere = 'cornerRadius' | 'lineWidth' | 'fontStyle' | 'shadow';

/** Renderer options as a component writes them: styling may be a `$token`. */
export type Tokened<T> = { [K in keyof T]: K extends TokenOnlyHere ? T[K] | Token : T[K] };

/**
 * Options whose value may be a `$token` reference, by the kind of value
 * expected. Colours additionally accept a gradient descriptor, whose stops
 * are resolved one by one.
 */
const COLOUR_KEYS = ['fillStyle', 'strokeStyle', 'tint'];
const SCALAR_KEYS = ['cornerRadius', 'lineWidth', 'fontSize', 'fontWeight', 'fontFamily',
  'fontStyle', 'letterSpacing'];
const OBJECT_KEYS = ['shadow'];

export class UIPainter {
  element: UIElement;

  constructor(element: UIElement) {
    this.element = element;
  }

  /** The screen-space renderer, or null before the element has a game. */
  get renderer(): UIRenderer | null {
    return this.element.game?.uiRenderer ?? null;
  }

  /** Width of UI space, in UI units. */
  get width(): number {
    return this.renderer?.width ?? 0;
  }

  /** Height of UI space, in UI units. */
  get height(): number {
    return this.renderer?.height ?? 0;
  }

  // === Draw calls ===

  drawRect(options: Tokened<RectOptions>): void {
    this.renderer?.drawRect(this.#prepare<RectOptions>(options));
  }

  drawText(options: Tokened<TextOptions>): void {
    this.renderer?.drawText(this.#prepare<TextOptions>(options, true));
  }

  drawImage(options: Tokened<ImageOptions>): void {
    this.renderer?.drawImage(this.#prepare<ImageOptions>(options));
  }

  drawSprite(options: Tokened<SpriteOptions>): void {
    this.renderer?.drawSprite(this.#prepare<SpriteOptions>(options));
  }

  drawLine(options: Tokened<LineOptions>): void {
    this.renderer?.drawLine(this.#prepare<LineOptions>(options));
  }

  drawArc(options: Tokened<ArcOptions>): void {
    this.renderer?.drawArc(this.#prepare<ArcOptions>(options));
  }

  drawPath(options: Tokened<PathOptions>): void {
    this.renderer?.drawPath(this.#prepare<PathOptions>(options));
  }

  drawParticles(options: Tokened<ParticlesOptions>): void {
    this.renderer?.drawParticles(this.#prepare<ParticlesOptions>(options));
  }

  // === Pass-through ===

  /**
   * Measure text, with the same typographic defaults `drawText` applies —
   * otherwise a component would lay out against one font and draw in
   * another.
   */
  measureText(text: string, style: Tokened<TextStyle> = {}): { width: number; height: number } {
    // Tokens resolved, opacity not: how transparent the text will be has no
    // bearing on how wide it is.
    return this.renderer?.measureText(text, this.#prepare<TextStyle>(style, true, false))
      ?? { width: 0, height: 0 };
  }

  pushTransform(transform: TransformOptions): void {
    this.renderer?.pushTransform(transform);
  }

  popTransform(): void {
    this.renderer?.popTransform();
  }

  pushClip(rect: ClipRect): void {
    this.renderer?.pushClip(rect);
  }

  popClip(): void {
    this.renderer?.popClip();
  }

  setCursor(style: string): void {
    this.renderer?.setCursor(style);
  }

  // === Internals ===

  /**
   * Resolve tokens, fold in inherited opacity and apply font defaults.
   *
   * Returns the input object itself when there is nothing to change, so the
   * common case of an already-literal style allocates nothing.
   *
   * @param options - Renderer draw options, possibly with tokens
   * @param isText - Apply typographic defaults
   * @param withAlpha - Fold in the inherited opacity
   */
  #prepare<T extends object>(options: Tokened<T>, isText = false, withAlpha = true): T {
    // Read and written by key here, whichever primitive the options are for.
    const given = options as Record<string, unknown>;
    const theme = this.element.theme;
    const alpha = withAlpha ? this.element.alpha : 1;
    let out = given;

    // Cloned lazily: the first field that actually changes creates the copy.
    const write = (key: string, value: unknown) => {
      if (out === given) out = { ...given };
      out[key] = value;
    };

    if (theme) {
      for (const key of COLOUR_KEYS) {
        const value = given[key];
        if (value === undefined) continue;
        const resolved = resolveColour(theme, value);
        if (resolved !== value) write(key, resolved);
      }
      for (const key of SCALAR_KEYS) {
        const value = given[key];
        if (typeof value !== 'string' || value.charCodeAt(0) !== 36) continue;
        write(key, theme.resolve(value));
      }
      for (const key of OBJECT_KEYS) {
        const value = given[key];
        if (typeof value !== 'string' || value.charCodeAt(0) !== 36) continue;
        const resolved = theme.resolve(value);
        // `elevation.none` is null; drop the key rather than passing null,
        // so backends take their no-shadow path.
        if (resolved) write(key, resolved);
        else if (out === given) { out = { ...given }; delete out[key]; }
        else delete out[key];
      }
      if (isText && given.fontFamily === undefined) {
        write('fontFamily', theme.get('font.family'));
      }
    }

    if (alpha < 1) {
      write('globalAlpha', ((given.globalAlpha as number | undefined) ?? 1) * alpha);
    }

    return out as T;
  }
}

/**
 * Resolve a colour that may be a token, a literal, or a gradient descriptor
 * whose stops are themselves tokens.
 */
function resolveColour(theme: Theme, value: unknown): unknown {
  if (typeof value === 'string') return theme.resolve(value);
  const { stops: given } = (value ?? {}) as { stops?: ColorStop[] };
  if (Array.isArray(given)) {
    let changed = false;
    const stops = given.map((stop) => {
      const colour = theme.resolve(stop.color);
      if (colour === stop.color) return stop;
      changed = true;
      return { ...stop, color: colour };
    });
    return changed ? { ...(value as GradientStyle), stops } : value;
  }
  return value;
}
