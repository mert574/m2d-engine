import { BaseRenderer } from '../core/renderers/baseRenderer.ts';
import type {
  ArcOptions, CameraView, ClipRect, ImageOptions, LightOptions, LineOptions, ParticlesOptions, PathOptions, PostEffects, RectOptions,
  RendererInitOptions, ShadowCasterOptions, SpriteOptions, TextOptions, TextStyle, TransformOptions
} from '../core/renderers/baseRenderer.ts';
import { identityViewport, type Viewport } from '../core/viewport.ts';
import type { GpuTimes } from '../core/profiler/profiler.ts';

/** The contract's methods a `RecordingRenderer` writes down. */
export type RecordedMethod =
  | 'init' | 'destroy' | 'resize' | 'setViewport' | 'clear'
  | 'beginGpuFrame' | 'endGpuFrame' | 'beginFrame' | 'endFrame' | 'beginScreenFrame' | 'endScreenFrame' | 'applyCamera'
  | 'drawSprite' | 'drawImage' | 'drawRect' | 'drawLine' | 'drawArc' | 'drawPath' | 'drawText'
  | 'drawParticles' | 'setAmbientLight' | 'drawLight' | 'drawShadowCaster' | 'setPostEffects'
  | 'pushTransform' | 'popTransform' | 'pushClip' | 'popClip' | 'measureText' | 'setCursor';

/** One call to `M`, with its arguments. */
export interface CallTo<M extends RecordedMethod> { method: M; args: Parameters<BaseRenderer[M]> }

/** One recorded call: `method` says which, and narrows `args`. */
export type RecordedCall = { [M in RecordedMethod]: CallTo<M> }[RecordedMethod];

/**
 * A renderer backend that records calls instead of rasterizing.
 *
 * Two uses:
 * 1. Verifying that engine/game code emits the correct abstract draw calls
 *    (entity placeholders, health bars, debug overlays, UI widgets).
 * 2. Verifying that UIRenderer forwards to the backend correctly.
 *
 * It deliberately inherits BaseRenderer's real shared logic (hitTest, debug
 * flags, stats, drawAnimation), so those behaviors are exercised for real.
 */
export class RecordingRenderer extends BaseRenderer {
  calls: RecordedCall[];
  cursor: string;
  destroyed: boolean;
  /** What to answer for a frame's GPU times. Null answers as a backend that cannot measure. */
  gpuScript: ((frame: number) => GpuTimes) | null = null;
  /** How many frames late an answer arrives. */
  gpuDelay = 0;
  #gpuUnanswered: number[] = [];
  declare element?: HTMLCanvasElement;
  declare ambientLight?: string | null;
  declare postEffects?: PostEffects | null;

  constructor() {
    super();
    this.calls = [];
    this.viewport = identityViewport(800, 600);
    this.cursor = 'default';
    this.destroyed = false;
  }

  #record<M extends RecordedMethod>(method: M, ...args: Parameters<BaseRenderer[M]>): void {
    this.calls.push({ method, args } as RecordedCall);
  }

  /** All recorded calls for a method name. */
  callsTo<M extends RecordedMethod>(method: M): CallTo<M>[] {
    return this.calls.filter(call => call.method === method) as CallTo<M>[];
  }

  /** First argument of each recorded call to a method (the options object). */
  optionsFor<M extends RecordedMethod>(method: M): Parameters<BaseRenderer[M]>[0][] {
    return this.callsTo(method).map(call => call.args[0]);
  }

  /** Ordered list of method names, for sequencing assertions. */
  sequence(): RecordedMethod[] {
    return this.calls.map(call => call.method);
  }

  reset(): void {
    this.calls = [];
  }

  // === Lifecycle ===
  override init(element: HTMLCanvasElement, options: RendererInitOptions = {}): void {
    this.element = element;
    // Like real backends: adopt the engine's viewport (width/height are
    // derived from it, not stored — BaseRenderer's getters own them).
    if (options.viewport) this.viewport = options.viewport;
    else if (options.width && options.height) this.viewport = identityViewport(options.width, options.height);
    this.#record('init', element, options);
  }

  override destroy(): void {
    this.destroyed = true;
    this.#record('destroy');
  }

  override resize(width?: number, height?: number): void {
    this.#record('resize', width, height);
    super.resize(width, height);
  }

  override setViewport(viewport: Viewport): void {
    this.viewport = viewport;
    this.#record('setViewport', viewport);
  }

  override clear(color?: string): void { this.#record('clear', color); }

  // === GPU timing ===
  override get gpuClock(): string { return 'recording'; }

  override beginGpuFrame(frame: number): void {
    super.beginGpuFrame(frame);
    this.#record('beginGpuFrame', frame);
  }

  override endGpuFrame(): void {
    this.#record('endGpuFrame');
    if (this.gpuTiming) this.#gpuUnanswered.push(this.gpuFrame);
    while (this.#gpuUnanswered.length && this.#gpuUnanswered[0]! <= this.gpuFrame - this.gpuDelay) {
      const frame = this.#gpuUnanswered.shift()!;
      this.reportGpuTimes(frame, this.gpuScript?.(frame) ?? 'unavailable');
    }
  }

  // === Frame control ===
  override beginFrame(): void {
    super.beginFrame();
    this.#record('beginFrame');
  }
  override endFrame(): void { this.#record('endFrame'); }
  override beginScreenFrame(): void { this.#record('beginScreenFrame'); }
  override endScreenFrame(): void { this.#record('endScreenFrame'); }
  override applyCamera(camera: CameraView): void { this.#record('applyCamera', camera); }

  // === Primitives ===
  override drawSprite(options: SpriteOptions): void {
    this.trackPrimitive('sprite');
    this.#record('drawSprite', options);
  }

  override drawImage(options: ImageOptions): void {
    this.trackPrimitive('sprite');
    this.#record('drawImage', options);
  }

  override drawRect(options: RectOptions): void {
    this.trackPrimitive('shape');
    this.#record('drawRect', options);
  }

  override drawLine(options: LineOptions): void {
    this.trackPrimitive('shape');
    this.#record('drawLine', options);
  }

  override drawArc(options: ArcOptions): void {
    this.trackPrimitive('shape');
    this.#record('drawArc', options);
  }

  override drawPath(options: PathOptions): void {
    this.trackPrimitive('shape');
    this.#record('drawPath', options);
  }

  override drawText(options: TextOptions): void {
    this.trackPrimitive('text');
    this.#record('drawText', options);
  }

  // === Lights, particles and post ===
  override drawParticles(options: ParticlesOptions): void { this.#record('drawParticles', options); }
  override setAmbientLight(color: string | null): void {
    this.ambientLight = color;
    this.#record('setAmbientLight', color);
  }
  override drawLight(options: LightOptions): void { this.#record('drawLight', options); }
  override drawShadowCaster(options: ShadowCasterOptions): void { this.#record('drawShadowCaster', options); }
  override setPostEffects(effects: PostEffects | null): void {
    this.postEffects = effects;
    this.#record('setPostEffects', effects);
  }

  // === Transform & clip ===
  override pushTransform(transform: TransformOptions): void { this.#record('pushTransform', transform); }
  override popTransform(): void { this.#record('popTransform'); }
  override pushClip(rect: ClipRect): void { this.#record('pushClip', rect); }
  override popClip(): void { this.#record('popClip'); }

  // === Queries ===
  override measureText(text: string, style?: TextStyle): { width: number; height: number } {
    this.#record('measureText', text, style);
    // Deterministic stand-in: proportional to length and font size.
    const size = parseInt(style?.fontSize as string) || 16;
    return { width: String(text).length * size * 0.5, height: size };
  }

  override setCursor(style: string): void {
    this.cursor = style;
    this.#record('setCursor', style);
  }
}
