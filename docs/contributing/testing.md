# Testing

```bash
npm test               # every suite but the browser tier, plus example scene validation
npm run test:node      # engine Node suite, no GPU
npm run test:gpu       # engine GPU suite: WebGL2 and WebGPU in Node
npm run test:browser   # engine browser tier in headless Chromium, on demand
npm run test:watch     # Node suite, re-run on change
npm run test:editor    # the editor's GUI, driven in a Chrome with the GPU
```

The engine's tests are three Vitest projects declared in `packages/engine/vitest.config.ts`. `npm test` runs `node` and `gpu`.

| Project | Files | Runs in | Why |
| --- | --- | --- | --- |
| `node` | everything outside `test/gpu/` and `test/browser/` | Node, with `@napi-rs/canvas` for fixtures | Fast. Everything that needs no GPU |
| `gpu` | `test/gpu/**` | Node, on the machine's GPU: WebGL2 through ANGLE, WebGPU through Dawn | Everything that builds a game or draws. The WebGL conformance run, curves, shadow lights, views, the view cull, and the `webgpu.*.test.ts` suites for the 3D renderer: lighting, shadows, props, streaming, the loader and pixel-level smoke scenes. `test/gpu/engine/` holds the engine-level suites that construct an `M2D` (resize lifecycle, settings menu, console, volumes, quality) |
| `browser` | `test/browser/**` and `test/gpu/*` | Headless Chromium through Playwright | What needs a real browser: Pointer Events, pointer lock, edit mode, WebGL context loss, the model loader's worker. It runs the `gpu` renderer files too, which checks the Node stand-ins against Chromium; `test/gpu/engine/` stays out, since those suites use Node's `window` stub. Not part of `npm test`: run it when you change one of those flows or the gpu environment |

All three load `src/testing/setup.ts`, which awaits `initPhysics()` once per worker so every suite can construct a game synchronously.

A suite that constructs an `M2D` in the node project installs a `window` global with `installWindowStub()` from `src/testing/environment.ts`. The stub carries the real `performance` object, which Rapier's WASM glue reads its clock through whenever `window` exists. A stub without it panics on the first physics step. See [Troubleshooting](./troubleshooting#development-environment).

In the examples workspace, `examples/test/scenes.test.ts` validates every example scene JSON against the loader twice: once against stub registries, for structure and cross-references, and once in a real headless game for every example folder with an `m2d.project.json`, with that game's own `register(game)`, so an actor property or constraint param its class does not declare fails the suite rather than the game. `sceneWriter.test.ts` holds the scenes to the canonical writer's form. Every example is also played headless with its real scene and cast: `rowWaves`, `fieldGate`, `keepIntents`, `groveTicks`, `beelineHeadless`, `circuitDriving` and the four that walk a level end to end and leave it on Escape (`valleyRun`, `facilityRun`, `workshopDrops`, `yardWalk`). `courtyards` and `meadow` check a property of the shipped scene files, since what matters there is the layout a person edits. A headless run catches a presentation read in simulation code (a renderer asked in a constructor, a camera read in a tick), which no other suite can.

## Layers

| Layer | File | Project | Proves |
| --- | --- | --- | --- |
| Backend contract | `conformance/rendererConformance.ts`, run once per backend | gpu, browser | A backend rasterizes every primitive correctly |
| Caller contract | `engineDrawCalls.test.ts` | node | Engine and actor code emit the right draw calls |
| UI and wiring | `uiRenderer.test.ts`, `rendererRegistry.test.ts`, `rendererRefusal.test.ts` | node | Screen-space forwarding, backend selection, the refusal without WebGL2 |
| Browser environment | `browser/environment.smoke.test.ts` | browser | WebGL2 exists, pixel readback is top-left, fixtures upload |
| Context loss | `browser/webglContextLoss.test.ts` | browser | A resize during a lost WebGL context is replayed on restore |

Engine-level suites: `viewport.test.ts` for sizing math and projection, `gpu/engine/resizeLifecycle.test.ts` for camera, input mapping and filter plumbing across resizes, `worldOverlay.test.ts`, `gpu/engine/settingsMenu.test.ts`, `pause.test.ts` (the loop's pause gate, the tick and `game.time` integration), `time.test.ts` (the clocks, the tick and timers, driven by hand), `determinism.test.ts` (the same scene at 30, 60 and 144 frames per second ends in bit-identical state; seeded replay; the camera's frame-rate correction), `sceneActions.test.ts`, `sceneLoader.test.ts`, `constraints.test.ts`, `geometry.test.ts`.

`input.test.ts` drives the input system through `game.input.push`, so the recognizers, router and coordinate mapping under test are the real ones. `browser/input.test.ts` covers what needs a browser: real `PointerEvent` mapping, canvas capture styles, delivery inside the DOM handler and listener cleanup.

`physics.test.ts` is the physics contract: units, fixed-step pacing, resting contact, body mutation, kinematic and character behaviour, events, queries, continuous collision detection and lifecycle. It asserts with tolerances and never against Rapier internals. `browser/physics.smoke.test.ts` checks the WASM module loads in a real browser.

### Conformance tests

`describeRendererConformance(harness)` renders scenes and samples pixels. Assertions sample shape interiors with a colour tolerance. Backends that antialias differently both pass, and no golden images are needed.

`describeGpuTimingConformance(name, harness)` (`conformance/gpuTiming.ts`) holds a backend to the [GPU time contract](./renderer-backend#gpu-time). The 2D suite includes it, and the 3D renderer and the recording renderer run it on their own.

### Recording renderer

`RecordingRenderer` (`src/testing/recordingRenderer.ts`) is a `BaseRenderer` that records calls instead of drawing. It catches wrong option names, unbalanced push and pop pairs and debug drawing that ignores the flag. It inherits the shared logic in `BaseRenderer` so that code is exercised too. `callsTo` and `optionsFor` are typed by the method they are asked for. `gpuScript` and `gpuDelayFrames` make it answer with GPU times of the test's choosing, a number of frames late.

### Helpers

| File | Provides |
| --- | --- |
| `src/testing/testGame.ts` | `makeTestGame` builds a game on a `RecordingRenderer`, typed as a `TestGame`: an `M2D` with that renderer, a 2D camera and a 2D physics world. `makeBody`, `expectBalancedStacks` |
| `src/testing/input.ts` | `pointerDown`, `click`, `drag`, `scroll`, `keyDown` and clock helpers over `game.input.push` |
| `src/testing/environment.ts` | Canvas creation and pixel readback for Node and the browser |
| `src/testing/setup.ts` | Awaits `initPhysics()` once per worker |
| `test/helpers/pixels.ts` | `snapshot`, `expectColorAt`, `expectNotColorAt`, `expectTransparentAt` |
| `test/helpers/fixtures.ts` | Test images |
| `test/helpers/gpuEnvironment.ts` | The `gpu` project's browser stand-ins. See [The gpu project](#the-gpu-project) |
| `test/helpers/cast.ts`, `scenarios.ts`, `net.ts` | The engine's own test cast and scenes |

## Test helpers for code on the engine

The helpers in `src/testing/` are the `m2d-engine/testing` entry, so the kit's tests, the examples' and a game's build on the same `makeTestGame`, `RecordingRenderer`, input and environment helpers instead of copying them. It is public API and versioned with the rest of the package; loading it needs `vitest` and, outside a browser, `@napi-rs/canvas` (both optional peer dependencies). `m2d-engine/testing/setup` is the setup module that compiles physics once per worker; Vitest's `setupFiles` takes a path rather than a package entry, so a package points it at a one-line local file that imports it (`packages/kit/test/setup.ts`).

What stays in `test/helpers/` is the engine's own: its pixel assertions, the GPU environment, and `cast.ts`, a cast composed from the engine's capabilities that drives its suites without ever importing the kit.

## Validating a new backend

One file. The WebGL2 backend's file is the template.

```ts
// test/gpu/webglRenderer.conformance.test.ts
import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { describeRendererConformance } from '../conformance/rendererConformance.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';

describeRendererConformance({
  name: 'WebGLRenderer',
  createRenderer: () => new WebGLRenderer({ contextAttributes: { preserveDrawingBuffer: true } }),
  createTarget: (width, height) => createCanvasElement(width, height),
  readPixels: readWebGLPixels
});
```

`readPixels` must return RGBA with a top-left origin. `readWebGLPixels` does the row flip that `gl.readPixels` needs. `readCanvas2DPixels` is the 2D counterpart. The renderer must keep its drawing buffer so the test can read it after the frame.

Nothing in the suite is gated: every primitive, tint, blending, batched particles, lights, shadow casters and the post pass are all held to. A backend under construction runs one group at a time with Vitest's `-t` filter (`npx vitest run --project gpu -t 'drawRect'`).

## The gpu project

`helpers/gpuEnvironment.ts` is installed before any test module loads. It gives `document.createElement('canvas')` a canvas whose `'2d'` context is Skia (`@napi-rs/canvas`), whose `'webgl2'` context is ANGLE (`@onirenaud/node-webgl`) and whose `'webgpu'` context is Dawn (`webgpu`, Dawn's own Node binding). Around it, it stands in for what the renderers reach for: `createImageBitmap`, `ImageBitmap`, `ImageData`, `OffscreenCanvas`, `requestAnimationFrame`, a `fetch` that reads `file:` URLs, and the document tree as far as the 3D renderer's HUD overlay walks it. Dawn's Node binding has no canvas and no external images, so the environment supplies a `GPUCanvasContext` over a texture and a `copyExternalImageToTexture` that uploads the source's pixels. Nothing in the engine knows it is in Node. The environment also keeps the promise of every `mapAsync` alive: the binding crashes Node when a buffer is destroyed with a map pending and the promise has been collected.

The GPU is the machine's own. Without one, Mesa's CPU drivers stand in: lavapipe for Dawn's Vulkan and llvmpipe for ANGLE's OpenGL. That is how CI runs it, with `mesa-vulkan-drivers`, `libgl1-mesa-dri` and `libegl1` installed. To run the suite on the CPU drivers on a machine that has a GPU:

```bash
VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LIBGL_ALWAYS_SOFTWARE=1 npm run test:gpu
```

`M2D_DAWN_ADAPTER` names Dawn's adapter instead, and an unknown name makes it list them. `NODE_WEBGL_BACKEND` picks ANGLE's backend (`vulkan`, `gl`, `gles`, `swiftshader`). The assertions compare pixels with each other (lit brighter than shadowed, red where the red box is) or sample shape interiors with a tolerance, so a real GPU and a software one both pass.

A test that needs a DOM element other than a canvas fails in this project with a message saying so. It belongs in `test/browser/`.

On a machine with lavapipe installed, Dawn prints two `artificially reduced` warnings per test worker while it lists the adapters. They come from the native library and cannot be silenced from JavaScript.

## The browser project

Run it when you change a flow only it covers (input, pointer lock, edit mode, context loss, the loader's worker) or `helpers/gpuEnvironment.ts`. One-time setup:

```bash
npx playwright install chromium
```

To use an installed Chrome or Chromium instead, set `M2D_BROWSER` to its path. It must support WebGL2.

```bash
M2D_BROWSER=/usr/bin/chromium npm run test:browser
```

Headless Chromium has no GPU. `vitest.browser.config.ts` passes flags so WebGL2 uses the SwiftShader software rasterizer, and WebGPU runs on Dawn over SwiftShader's Vulkan. `browser/environment.smoke.test.ts` fails first with a clear message if WebGL2 is still unavailable, and `gpu/webgpu.smoke.test.ts` does the same for WebGPU. The Vulkan flags are load-bearing: with only the ANGLE flags, the WebGPU instance is torn down on first use. The config also launches Chromium without `DISPLAY`: SwiftShader's display connects to the X server named there even when headless, and a server that refuses it leaves the page with no WebGL2 at all. A 2D-canvas snapshot of a WebGPU canvas reads back empty under SwiftShader, so 3D tests read pixels through `renderer.readPixels()` in the same task as the draw.

Under SwiftShader, WebGPU also gets an invalid texture from a drawn 2D canvas, or from a bitmap made of one with `createImageBitmap`'s default options. A test that paints its own texture passes `{ colorSpaceConversion: 'none', premultiplyAlpha: 'none' }`, as the engine's loaders do. `makeRedBlueBitmap` in `test/helpers/fixtures.ts` is one.

The files run one at a time. Every page shares Chromium's one GPU process, so running them side by side takes as long and makes tests time out waiting for each other.

On a machine with a GPU, real-GPU flags replace the SwiftShader ones and run the tier several times faster:

```bash
M2D_BROWSER_FLAGS='--use-angle=gl-egl --enable-unsafe-webgpu --enable-features=Vulkan --ignore-gpu-blocklist' npm run test:browser
```

On Windows, with an installed Chrome (PowerShell):

```powershell
$env:M2D_BROWSER = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:M2D_BROWSER_FLAGS = '--enable-unsafe-webgpu --ignore-gpu-blocklist'
npm run test:browser
```

An installed Chrome there has no WebGPU adapter with the default flags.

A minimal Linux or WSL2 install may lack system libraries. If the browser fails with `error while loading shared libraries`:

```bash
sudo npx playwright install-deps chromium
# or on Ubuntu 24.04
sudo apt-get install libnspr4 libnss3 libasound2t64
```

## The editor's GUI

`scripts/driveEditor.ts` (`npm run test:editor`) drives the real editor. It starts an editor host for each suite, opens it in a Chrome with the GPU, and uses real pointer input: click to pick, a gizmo drag that must commit one edit, isolate, play and stop, and undo back to clean. It saves nothing. The example projects are driven in place, and unsaved edits only touch the git-ignored `.m2d/journal/`. A suite refuses a scene that opens with unsaved edits, such as a journal replayed from an earlier session, because undoing back to clean would walk into them and the host would then drop the journal. The template suite makes a fresh project in a temp folder.

```bash
npm run test:editor                       # every suite: examples, lot, platformer, paths, circuitRoad, playtest, settle, look, search, template2d
node scripts/driveEditor.ts examples     # every example project opens on its first scene, plays and stops clean, then opens each other scene without a problem, checked against the game's classes
node scripts/driveEditor.ts lot --headed # one suite, with the window shown
node scripts/driveEditor.ts --out shots  # keep the screenshots somewhere known
```

Each suite writes screenshots and a `report.json` to `--out`, a temp folder by default. The exit code is non-zero when a check fails. The browser comes from `packages/editor-host/src/chrome.ts`, the same launcher as the MCP `screenshot_scene`. It uses `M2D_CHROME`, then the installed Chrome on Windows, then the Windows Chrome under WSL, then Playwright's Chromium. Each launch asks for debugging port 0 and reads the port Chrome took from its own profile. A port picked in advance could be taken by another agent's Chrome, and the harness would then drive and close that browser. The launcher also reaps its browser synchronously when the process exits, because a graceful close can lose the shutdown race: Vite installs its own SIGTERM handler and exits as soon as its server has closed.

## A passing test is quiet

Output belongs to failures. A test that expects the engine to refuse something silences the line it provokes (`const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})`, then asserts what was said and restores). A test that only happens to build a net client turns the client's logging off with `game.netLogLevel = 0`. Numbers a reader would want when a check fails go in the assertion's message, which prints only then.

Under an agent's terminal Vitest picks a minimal reporter that hides what passing tests print, so a noisy suite looks silent there and floods the CI log. Run `npx vitest run --reporter=default` to see what CI sees.

## Keeping the suite honest

The conformance suite was checked by mutation testing when it was written. Ten bugs were injected into a backend, among them swapped flips, an ignored `isScreenSpace`, a dropped `cornerRadius`, transposed tiles, a `popTransform` that did not restore and an ignored `globalAlpha`. All ten were caught. Repeat that exercise after adding tests to confirm they can fail.
