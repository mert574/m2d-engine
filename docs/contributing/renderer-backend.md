# Writing a renderer backend

A backend is a class that extends `BaseRenderer` and implements every method that throws `Method not implemented`. The engine, the UI layer and the conformance suite work against that contract, so a new backend needs no changes elsewhere. `packages/engine/src/core/renderers/webglRenderer.ts` is the reference backend.

## Skeleton

```ts
import { BaseRenderer, identityViewport, type RendererInitOptions } from 'm2d-engine/renderers';

export class MyRenderer extends BaseRenderer {
  target: HTMLCanvasElement | null = null;

  override init(element: HTMLCanvasElement, options: RendererInitOptions = {}): void {
    this.target = element;
    if (options.worldFilter) this.setWorldFilter(options.worldFilter);
    this.setViewport(options.viewport || identityViewport(
      options.width || this.viewport.viewWidth,
      options.height || this.viewport.viewHeight
    ));
  }

  override destroy(): void { this.target = null; }
  // ... the methods below
}
```

Register it, then select it by name or pass the class.

```ts
import { registerRenderer } from 'm2d-engine/renderers';
registerRenderer('mine', MyRenderer);
new M2D(canvas, { renderer: 'mine' });
```

## Lifecycle

| Method | Contract |
| --- | --- |
| `init(element, options)` | Store the element, create contexts, apply `options.worldFilter`, then `setViewport`. `options.viewport` may be missing, in which case build an identity viewport from `options.width` and `options.height` |
| `setViewport(viewport)` | Store the viewport and size every surface from it. The backing store is `backingWidth` by `backingHeight`. The world surface is `worldWidth` by `worldHeight`. Store it even when you cannot act on it yet, such as during a lost GPU context. Apply the latest one on restore |
| `destroy()` | Release every GPU or DOM resource. The engine calls it last in `game.destroy()` |
| `setWorldFilter(filter)` | The base stores `linear` or `nearest`. Override and call `super` if the change needs immediate action. Read `this.worldFilter` when presenting the world surface |

The viewport fields are described in [The viewport](../guide/display#the-viewport). Read sizes from `this.viewport`, never from the element.

## The frame

Each frame the engine calls, in order: `clear(color)`, `beginFrame()`, `applyCamera(camera)`, world draw calls, `endFrame()`, then one or more `beginScreenFrame()` and `endScreenFrame()` pairs around UI draw calls.

| Method | Contract |
| --- | --- |
| `clear(color)` | Fill the presented surface with `color`, or make it transparent when `color` is missing. Ignore any screen-space transform |
| `beginFrame()` | Start the world pass. Clear the world surface to opaque black. Call `super.beginFrame()` so frame rate and statistics update |
| `applyCamera(camera)` | Translate world drawing by `camera.width / 2 - camera.x` and `camera.height / 2 - camera.y` |
| `endFrame()` | Present the world surface into the content rectangle `contentX`, `contentY`, `contentWidth`, `contentHeight`, scaled with `worldFilter`. At native resolution the surface and the content rectangle match |
| `beginScreenFrame(part = 'UI')` | Start drawing in UI units onto the backing store at full resolution. One UI unit is `uiScale` backing pixels. `part` is `'UI'` or `'overlays'`, the name of the pass's GPU span |
| `endScreenFrame()` | Restore whatever `beginScreenFrame` set |

The world is rasterized at the world surface size and scaled up on presentation. The conformance suite checks that a lower render resolution produces a coarser world. A backend that draws the world at display resolution and only reports the lower size fails it.

## GPU time

The engine brackets everything it draws in a frame, the world pass and every screen pass, with `beginGpuFrame(frame)` and `endGpuFrame()`. A backend answers once for each frame it was asked to measure.

| Member | Contract |
| --- | --- |
| `gpuClock` | A getter naming the clock, such as `'webgl2'` |
| `beginGpuFrame(frame)` | The base stores the number as `gpuFrame` and sets `gpuTiming` when one of `gpuAskers` wants times. Override and call `super` to start measuring |
| `endGpuFrame()` | The last draw call has been made. The renderer may have been destroyed during the frame |
| `reportGpuTimes(frame, times)` | Call it once per measured frame, in that frame or a later one, with `{ totalMs, spans }` or `'unavailable'` |

Each span is `{ name, start, ms }` in milliseconds. `start` counts from the start of the frame's GPU work and is `null` when the backend measures lengths only. `totalMs` is measured across the whole frame, since passes can overlap.

A backend that cannot measure answers `'unavailable'` and never 0.

```ts
override get gpuClock(): string { return 'mine'; }

override endGpuFrame(): void {
  if (this.gpuTiming) this.reportGpuTimes(this.gpuFrame, 'unavailable');
}
```

A backend with zones or counters of its own overrides `attachProfiler(profiler)`, calls `super` and registers them on the profiler it was given. It is called before or after `init`. `webgl/sources.ts` and `webgpu/sources.ts` hold the two backends' sources. Until a game attaches one, `this.profiler` is an unread one that records nothing.

While `gpuTiming` is `false` the backend makes no query and reads nothing back. It is decided as the frame begins and does not change inside it. A backend that draws through a second one gives it the same `gpuAskers` and passes both calls on, as the 3D renderer does for its HUD.

## Switches

A new rendering feature ships with a switch that turns it off, so its cost can be measured. A switch skips the feature's work: its passes, its draws and what it uploads. Setting a strength to 0 is not a switch while the pass still runs.

```ts
import { renderSwitch, type RenderSwitch } from './switches.ts';

#switch = { glow: renderSwitch('glow', 'The glow around bright sprites') };
#switches = Object.values(this.#switch);

override get switches(): readonly RenderSwitch[] { return this.#switches; }
```

The code that does the work reads `this.#switch.glow.on`, once per pass or per draw and never per vertex. `takes` names the backend's other switches that go off with it. The engine makes each switch an `r_dbg_` cvar.

Override `whenSwitched()` when a switch takes frames to apply, for example because a shader compiles first. It resolves once every frame drawn after it obeys the switches.

A feature that is part of a larger shader is marked in the shader's source, between comment lines that name the switch with underscores for spaces:

```glsl
//#if vignette
color *= 1.0 - u_vignette * smoothstep(u_vignetteStart, 1.0, r);
//#else
// what runs instead, if anything
//#endif
```

`withoutFeatures(source, off)` in `shaderFeatures.ts` cuts the features in `off`, and the source as written is the shader with every feature on. Compile a version without the features whose switches are off the first time they are off, and keep it: the WebGL backend's composite does this in `EffectsPass`, and the WebGPU backend's mesh, resolve and composite pipelines in `PipelineVariants`. `test/shaderFeatures.test.ts` checks that each feature's code goes and the rest stays.

The conformance harness checks that the switches start on and have names of their own. Add a test beside the backend that the work goes when the switch is off and comes back when it is on, as `test/gpu/engine/renderSwitches.test.ts` does.

## Draw primitives

Every draw method receives one options object. The shapes and defaults are in the [renderer API reference](../reference/renderer#primitives). Each method must:

- Route to the world surface, or to the screen when `isScreenSpace` is `true`.
- Apply the common options `globalAlpha`, `shadow` and `blend`. Alpha applies once to the whole primitive. A shadow is cast once by the combined fill and stroke silhouette. `blend` may be ignored when `blendModes` is not claimed.
- Accept a colour string or a gradient descriptor for `fillStyle` and `strokeStyle`. Gradient coordinates are in the draw call's space.
- Call `trackPrimitive('sprite')`, `trackPrimitive('text')` or `trackPrimitive('shape')` once per call, and `trackStateChange(state)` or a direct increment of `stats.drawCalls` and `stats.stateChanges` for what the backend submitted.

Two behaviours are pinned by tests because backends get them wrong. A partial `drawArc` fill is the circular segment between the arc and its chord. Translucent gradient stops are premultiplied once.

`drawAnimation` has a working implementation in the base. `drawParticles` is a backend's own: a packed buffer drawn as a few batched calls with per-particle colour.

## Transform and clip stacks

`pushTransform`, `popTransform`, `pushClip` and `popClip` share one stack and nest strictly. Record the kind of each push so a mismatched pop can be detected. Each entry belongs to the world or the screen pass, chosen by `isScreenSpace` on the push.

## Text

`drawText` renders a string with the given font, alignment and baseline, with an optional outline drawn under the fill. `measureText(text, style)` returns `{ width, height }` for the same font. A GPU backend can rasterize text through a 2D canvas into a texture, as the WebGL2 backend does in `webgl/textLabels.ts`.

## Lights and post effects

`setAmbientLight`, `drawLight`, `drawShadowCaster` and `setPostEffects` are part of the contract like every draw call. The WebGL2 backend's `webgl/effectsPass.ts` is the reference: lights accumulate into a light map multiplied over the world at `endFrame`, casters block the lights drawn with `shadows` (those with a `rise` stand, and their sides and tops are lit on their own terms, in `webgl/standingWalls.ts`), and the post pass runs between the world and screen passes.

## Cursor

`setCursor(style)` sets the CSS cursor on the element. Under pointer lock the engine draws its own cursor through the UI pass, so this only matters when the pointer is free.

## Testing it

Add one test file that hands the backend to the conformance harness. Put it under `test/gpu/` if the backend draws through WebGL2 or WebGPU, under `test/browser/` if it needs something only a browser has, otherwise under `test/`.

```ts
import { MyRenderer } from '../../src/core/renderers/myRenderer.ts';
import { describeRendererConformance } from '../conformance/rendererConformance.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';

describeRendererConformance({
  name: 'MyRenderer',
  createRenderer: () => new MyRenderer(),
  createTarget: (width, height) => createCanvasElement(width, height),
  readPixels: readWebGLPixels
});
```

`readPixels` returns RGBA with a top-left origin. The whole suite runs; a backend under construction uses Vitest's `-t` filter to run one group at a time. [Testing](./testing#validating-a-new-backend) has the details.

Then run the registry tests, `npm test`, and view the examples with `renderer: 'mine'` in their options.
