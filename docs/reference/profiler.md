# Profiler

`game.profiler` records what each frame spent its time on. Sources write to it: the engine, the renderers and your own code. Tools read it through `snapshot()`. It is off by default and keeps only the length of the last frames while off.

The engine registers [zones](#the-engine-s-zones) for every phase of the frame and [counters](#the-engine-s-counters) for what makes one expensive. Both renderers time their part of it on the [GPU](#gpu-times).

## The overlay

**Shift+F3** opens the profiler's panel in any game, and so does `prof_overlay 1` in the [console](./console). It sets `prof` to 1 while it is open, unless the level was set already, and puts it back to 0 when it closes. It is loaded the first time it opens.

- **The limit**: what holds the frame back, read off the last 60 frames.

  | Hint | When |
  | --- | --- |
  | `CPU-bound` | The CPU is busy for most of the frame, longer than the GPU |
  | `GPU-bound` | The GPU is busy for most of the frame, longer than the CPU. Every clock counts: a 3D world and its HUD share one GPU |
  | `catching up: N ticks a frame` | A frame runs more than one tick and the simulation is over half its CPU time, so slow frames make the next ones slower |
  | `waiting for the display` | Neither is busy for three quarters of the frame |

  Below it are the median frame, the CPU and the GPU time.
- **The graph**: one column a frame, the last 150. The largest top-level zones are stacked in colour, the rest of the CPU time in grey, the frame's wait faint above, and the GPU time as a red mark. The green line is 60 fps. The scale is the first of 33, 67, 133 and 267 ms that the tallest frame fits.
- **The breakdown**: what `prof_print` prints, averaged over the last 60 frames and refreshed four times a second. Click a section's first line (`- CPU`, `- GPU (webgl2)`, the counts) to fold it to that line, and again to open it. A folded section stays folded as its numbers change.

Click a column to freeze the recording and read that frame alone. While frozen, the arrow keys step to the frame before or after. Click the picked frame again to record afresh: the frozen frames are dropped. Turning off `prof_freeze` does the same.

Online, the panel asks the server for its ticks while it is open. A server with [`debug`](../guide/multiplayer#seeing-the-server-from-a-client) on sends them, and a **Server** section follows the breakdown: the mean tick and how late ticks began, the server's own breakdown under it, and a graph of its last 150 ticks against the tick's length. It folds like the others. Any other server sends nothing, and the section says so.

The panel times itself in the zone `draw overlays > profiler overlay`, and its GPU time is in the `overlays` span.

## Recording

In any game with the [developer console](./console), open it with the backquote key:

1. Type `prof 1`, or `prof 2` for the cost of each class.
2. Close it and play for a few seconds.
3. Open it and type `prof_print`. The report is longer than the console: scroll it with the wheel or PageUp.
4. Type `prof 0` to stop.

`prof_print` averages the recorded frames, the last 300. It lists CPU zones under the one they are in, the slowest first, then GPU times, counts, gauges (under `Levels`) and the slowest classes. Anything under 0.005 ms is left out. The last frames include drawing the console, under `overlays`.

From code:

```ts
game.profiler.level = 1;
// play for a while
console.log(JSON.stringify(game.profiler.snapshot()));
```

`game` is the instance your page created. It is not a global, so the browser's own console sees it only when the page puts it on `window`.

| Level | Records |
| --- | --- |
| `0` | The length of each frame. The default |
| `1` | Zones, counters, gauges, tables and GPU times |
| `2` | Also the time of each [actor and constraint class](#class-costs). This slows the frame |

Recording starts with the next frame and its buffers exist only while it runs. Setting the level to `0` drops everything recorded. No profiler setting is saved, so every load starts at `0`.

| Property or method | Meaning |
| --- | --- |
| `level` | The level above |
| `clock` | A function returning milliseconds. Default `performance.now` |
| `budgetMs` | Freeze the recording when a frame takes longer than this. Default `0`, no budget |
| `freeze()` | Keep the recorded frames and record no more. GPU times still on their way are accepted |
| `unfreeze()` | Record again, starting empty |
| `frozen` | `'manual'`, `'budget'` or `null` |
| `frame` | The number of the newest frame |
| `frameTimes()` | The length of the last 300 frames in milliseconds, oldest first. Kept at every level |
| `snapshot()` | Everything recorded, as plain data |

The [console variables](./console#engine-cvars) `prof`, `prof_freeze` and `prof_budget` set the same things.

A frame lasts until the next one begins, so it includes the wait for the display. A page that was hidden leaves the frame before it without a length.

## Traces

`prof_capture` records the next 300 frames from empty, at the current level or 1, and freezes. `prof_capture 60` records 60. `prof_export` then saves the recorded frames as a JSON trace, `m2d-profile-<time>.json` unless given a name. Open it at [ui.perfetto.dev](https://ui.perfetto.dev), or in Chrome DevTools' Performance panel with *Load profile*.

| Track | Holds |
| --- | --- |
| `Frames` | One slice a frame, as long as the frame. Its arguments have the CPU time and, at level 2, the slowest classes |
| `CPU` | The zones, nested as they ran |
| `GPU (<clock>)` | Each clock's passes, from the frame's start. A WebGL pass has a length and no start, so its passes follow each other; WebGPU passes keep their overlap. The GPU's own clock is not the page's, so a pass is placed in its frame, not at the moment it ran |
| Counters | Each counter and gauge, named with its unit: `bytes uploaded bytes` |

`profileTrace(snapshot)` returns the same trace as data. The editor's MCP tool [`profile_scene`](../guide/editor#agents) can save one too.

## Zones

A zone is a named stretch of the frame. Register it once and wrap the work.

```ts
const pathing = game.profiler.zone('pathing');

const paths = game.profiler.measure(pathing, () => findPaths());
```

`measure(id, work)` returns what `work` returns. `begin(id)` and `end(id)` mark the same zone without a function.

Zones nest. Wrap a whole phase ("all paths") and never one item of a loop. `end` also closes any zone left open inside it, and the end of the frame closes the rest.

### The engine's zones

| Zone | Holds |
| --- | --- |
| `resize`, `clear` | A resize that was due, and clearing the canvas |
| `GPU timers` | Starting and reading the [GPU times](#gpu-times): what measuring itself costs |
| `input` | Delivering input at the start of the frame, and clearing it at the end |
| `simulation` | The frame's ticks and the timers due. One `tick` for each tick, which holds `tick input`, `intents`, `navigation`, `tick entities`, `rules`, `tick hook` and `physics` |
| `network` | On a client of a server: sending input, and reading the world to draw |
| `events` | Showing what the ticks did |
| `camera`, `update entities` | Presentation updates. `update hook` is the scene's `onUpdate` |
| `update UI` | The scene's UI, then tweens and the screens over it |
| `draw world` | See below |
| `draw UI`, `draw overlays` | The scene's UI, then annotations, screens, the cursor and the profiler's overlay (`profiler overlay`) |
| `loading screen` | The frame drawn during a scene switch |

Inside `draw world`:

| 2D | 3D |
| --- | --- |
| `sort entities` | `fill frame`: describing the frame, animation included. Holds `stream models` |
| `layer <name>` for each tile layer | `plan shadows`, `upload`, `lay out instances` |
| `draw entities`, once between each pair of layers | `encode` and `submit`, once for each view |
| `compose world`: lights, post effects and scaling, when the level uses them | |

`draw hooks` is the scene's own drawing: `onDrawBackground` and `onDraw` in 2D, `onRender` in 3D. `submit batch` (one for each WebGL2 draw call) and `rasterize text` (one for each new label) appear under whatever drew them. Time spent in no zone is the frame's `unaccountedMs`.

## Counters, gauges and tables

| Source | Register | Write | Each frame |
| --- | --- | --- | --- |
| Counter | `counter(name, source?)` | `count(id, amount = 1)` | Starts at 0 |
| Gauge | `gauge(name, read, source?)` | The profiler calls `read()` as the frame ends | Holds the value read |
| Table | `table(name, source?)` | `addRow(id, name, value, count = 1)` adds to the row of that name | Starts empty |

`source` is `{ unit, note }`. `unit` is `'count'` (the default), `'ms'` or `'bytes'`. `note` is a line for a tool to show beside the numbers. Registering a name again returns the same source.

`countersFor(kinds, name)` registers one counter for each of a fixed list of kinds and returns them by kind.

Simulation code may write to the profiler. It never reads it. See [Determinism](../contributing/determinism).

### The engine's counters

Both dimensions count `bytes uploaded`, the buffers and images sent to the GPU. A 3D frame's number includes its HUD, and the HUD fills the 2D counters below.

| 2D counter | Counts |
| --- | --- |
| `batches ended: <cause>` | WebGL2 draw calls by what ended them. The causes add up to the batches drawn |
| `drop shadows` | Shapes, sprites and labels drawn with a `shadow` |
| `labels rasterized` | Labels that were not in the cache |
| `shadowed lights` | Lights drawn around shadow casters |
| `light casters` | The casters those lights reach, counted once for each light |

| Cause | The batch ended because |
| --- | --- |
| `blend` | The next draw uses another blend mode |
| `drop shadow` | A shadow was drawn offscreen, which costs up to three batches. A label keeps its own shadow and does without, unless its transform scales it |
| `gradient` | The next draw uses a gradient, or another one |
| `texture` | The next draw uses another image or label, or goes between an image and a plain colour |
| `clip` | A clip began or ended. Each one costs up to four batches |
| `buffer full` | The batch was as large as one can be |
| `end of pass` | The world or a UI pass was finished |

A draw that changes several things is put down to the first that applies, in the table's order.

| 3D counter | Counts |
| --- | --- |
| `draw lists recorded: <reason>` | Passes whose draws were encoded again instead of replayed. The reason is `new pass`, `groups changed` (a geometry, material or level of detail came or went), `bindings changed` (a buffer or shadow map was replaced), `skipped groups changed` (a pass's camera or light came to see other groups), `frame discarded` (the GPU refused the last frame) or `targets changed` (a [switch](#switches) rebuilt the main pass) |
| `sun shadow passes`, `spot shadow passes` | Shadow maps drawn |
| `point shadow passes` | Faces of point light shadow cubes redrawn. A lamp with nothing moving near it redraws none |
| `environment bakes` | Times the sky's light was computed again |
| `models streamed in`, `models streamed out` | Prop models that arrived and were let go as the camera moved |

## GPU memory

`renderer.memory` records every texture, render target and buffer a renderer holds, item by item, with its size in bytes. A 3D renderer's count includes its HUD's WebGL context. Sizes are what each allocation asks for: every mip level, layer and sample, with compressed formats counted by block. A driver's padding is not counted.

| Kind | Holds |
| --- | --- |
| `textures` | Images, sprites, label textures, gradients, lookup tables and the baked sky |
| `geometry` | Vertex and index buffers |
| `render targets` | What a pass draws into: the scene, light and post-processing targets, depth, and shadow maps |
| `buffers` | Uniforms, instances, light lists, indirect draws and readbacks |

The profiler gauges each kind as `GPU memory: <kind>`, so `prof_print`, traces and the [benchmark](../contributing/benchmark) show them. `prof_memory [items]` prints the totals and the largest items, ten by default. `memory.totals()`, `memory.total` and `memory.largest(count)` return the same numbers, and `memoryReport(memory)` the lines.

A level that is left returns to the total it started from, except for caches every scene shares, such as the unit box primitive meshes draw. A destroyed renderer holds nothing.

## Class costs

At level 2 the engine times every entity's turn and fills these tables, in milliseconds. A row is a class, under the name scenes use for it.

| Table | Rows |
| --- | --- |
| `tick: actors`, `tick: constraints` | `fixedUpdate` |
| `update: actors`, `update: constraints` | `update` |
| `draw: actors`, `draw: constraints` | `draw`. In 3D an actor's row is the work of adding it to the frame |
| `draw: animated models` | Posing an animated 3D model, by its key in the scene's `assets.models` |

Time spent in a constraint or an animation is not its actor's, so the rows of one phase add up. `count` is the number of turns. An actor outside the view still has a draw turn, and a suspended constraint has none.

A browser's clock moves in steps of up to 0.1 ms and most turns are shorter. Add the rows up over many frames before you compare them: one frame shows mostly zeros.

Timing each call costs time itself, so compare the rows with each other and take the length of a frame from level 1. Changing between levels 1 and 2 keeps what is recorded.

## GPU times

A renderer measures its GPU time only while someone asks. The profiler asks while its level is above 0, and the expanded [readout](./ui#performancestats) asks while it shows. Other code joins through the renderer.

```ts
const reader = {
  wantsGpuTimes: true,
  addGpuFrame({ frame, clock, times }) { /* ... */ }
};
game.renderer.gpuAskers.add(reader);
```

An answer is for one frame on one clock and can arrive several frames later. The profiler adds it to the frame it was measured in, and drops it when that frame has left the recording. A 3D game has two clocks, `webgpu` for the world and `webgl2` for the HUD, and their times do not compare. `times` is `{ totalMs, spans }`, or `'unavailable'` when the browser cannot measure. Some browsers round GPU times to 0.1 ms, so a short span can read 0.

`totalMs` is the time in which at least one span was running. Spans can overlap, so it can be less than their sum.

### 2D spans

A 2D frame is up to five spans one after another, so they add up to `totalMs`. Their `start` is `null`.

| Span | Covers |
| --- | --- |
| `world` | Layers, entities and the scene's own drawing |
| `lights` | The light map, shadowed lights included |
| `post` | Post effects, and putting a world drawn at another resolution on the canvas |
| `UI` | The scene's UI |
| `overlays` | Annotations, screens and the cursor |

`lights` is there only when the level uses lights or post effects, and `post` only then or when the world is scaled. The HUD of a 3D game is timed the same way on the `webgl2` clock, as `UI` and `overlays`. The [views](./engine-options) beyond the first are not measured in 2D.

WebGL2 times need the `EXT_disjoint_timer_query_webgl2` extension, which not every browser offers. A frame the GPU was interrupted in is `'unavailable'`.

A page the browser throttles, in a hidden or background pane, reads tens of milliseconds more in the last span that draws anything: `UI`, or `overlays` while the overlay is open. That is the browser holding the frame, not drawing. Read GPU times from a page in front.

### 3D spans

| Span | Covers |
| --- | --- |
| `mipmaps` | Smaller copies of images seen for the first time |
| `environment bake` | The sky's light, when the sky changed |
| `cull` | Choosing what each pass draws, and which lights reach where |
| `sun shadows`, `spot shadows`, `point shadows` | The shadow maps drawn this frame |
| `main` | The sky, every mesh and the particles |
| `ambient occlusion`, `resolve`, `anti-aliasing`, `depth of field`, `motion blur`, `exposure`, `bloom`, `composite` | Each post stage that ran. `resolve` joins the light and adds fog. `composite` is the last step, onto the canvas |
| `other views` | Everything drawn for the [views](./engine-options) beyond the first |

A frame that drew no world answers with no spans.

## Switches

Each rendering feature can be switched off to see what it costs. Off skips the feature's work: its passes, its draws and what it uploads. Each switch is a boolean cvar named `r_dbg_` and the feature. All are on to start, none is saved and none is in the settings menu.

```text
r_dbg_bloom 0
r_dbg_bloom 1
```

| Cvar | Dimensions | Off skips |
| --- | --- | --- |
| `r_dbg_lights` | 2D | The light map: ambient light and every light. Light shadows go with it |
| `r_dbg_light_shadows` | 2D | Lights blocked by shadow casters. The lights draw unshadowed |
| `r_dbg_bloom` | 2D | The bright pass and its blur, and adding the glow in the composite |
| `r_dbg_blur` | 2D | The `blur` post effect |
| `r_dbg_drop_shadows` | 2D | The shadows of shapes, sprites and labels |
| `r_dbg_text` | 2D | Every label and its shadow |
| `r_dbg_particles` | 2D and 3D | Particle fields |
| `r_dbg_tile_layers` | 2D | Every tile layer and the background |
| `r_dbg_distortion`, `r_dbg_glitch`, `r_dbg_chromatic_aberration`, `r_dbg_grade`, `r_dbg_scanlines`, `r_dbg_grain`, `r_dbg_vignette`, `r_dbg_flash` | 2D | That post effect's code in the composite shader |
| `r_dbg_normal_maps` | 3D | Normal maps, in the mesh shaders |
| `r_dbg_reflections` | 3D | The environment's specular reflection and the clear coat's, in the mesh shaders |
| `r_dbg_fog` | 3D | Fog by depth, in the resolve shader |
| `r_dbg_film` | 3D | Vignette and grain, in the composite shader. `r_film` only sets their strengths to 0 |
| `r_dbg_msaa` | 3D | 4x multisampling of the main pass: it draws one sample a pixel, straight into the post stack's targets |
| `r_dbg_normal_depth` | 3D | The main pass's normal and depth target. Ambient occlusion, depth of field and fog go with it |
| `r_dbg_velocity` | 3D | The main pass's velocity target. Temporal anti-aliasing and motion blur go with it |
| `r_dbg_draw_skipping` | 3D | Leaving out the draws the GPU's cull will leave empty. Each group's instances are binned into 32 m cells, and a pass skips a group none of whose cells is at its level of detail, inside its frustum and, for a shadow map, casting. Off issues every group in every pass, as the renderer did before |
| `r_dbg_level_fade` | 3D | The dithered cross-fade, over 0.4 s, of an instance that crosses between two levels of detail. Off switches at once |
| `r_dbg_shadow_detail` | 3D | Level of detail by shadow map: a sun cascade draws a caster at no finer a level than the share of that cascade it covers, so a wide cascade casts the casters near the camera coarse. Off casts each at the camera's level |
| `r_dbg_sky` | 3D | The sky behind the meshes |
| `r_dbg_opaque_meshes` | 3D | Opaque meshes in the main pass. Their shadows stay |
| `r_dbg_transparent_meshes` | 3D | Blended meshes in the main pass. Their shadows stay |
| `r_dbg_point_and_spot_lights` | 3D | Every point and spot light and their shadows |
| `r_dbg_environment_rebakes` | 3D | Baking the environment again when the sky changes. The first bake stays |
| `r_dbg_hud` | 2D and 3D | The scene's UI. Menus, the readout and other overlays stay |

One debug setting is a number, not a switch: `r_dbg_lod_distance` multiplies every 3D level-of-detail switch distance, from 0.05 to 4. At `0.2` each level hands over at a fifth of its distance, so a walk crosses the boundaries and their cross-fades within a few steps. It is not saved.

`game.renderSwitches` lists every switch of the game as `{ cvar, description, takes }`, where `takes` holds the cvars of the switches that go off with it. In a 3D game it also lists the post stages the player can turn off: `r_taa`, `r_ao`, `r_dof`, `r_motionblur`, `r_autoexposure` and `r_bloom`, and multisampling, `r_msaa`. Those are saved settings.

A renderer's own switches are `renderer.switches`. `renderer.whenSwitched()` resolves once every frame drawn from then on obeys them.

A switch for a feature inside a larger shader draws with a second version of that shader, without the feature's code. It is compiled the first time the switch goes off, so a game that never uses one compiles nothing extra. In 3D it compiles in the background, and frames keep the shader they had until it is ready; `whenSwitched()` waits for it.

A switch for the main pass's targets rebuilds, on the next frame, its pipelines, every view's targets and the recorded draw lists. A post stage that reads a target that is gone does not run, whatever its own setting says.

## Feature costs

`prof_costs` measures what each rendering feature costs the scene on screen. It pauses the game, turns each switch off and on again several times and compares the frames. It also halves `r_resolution`, which prices filling pixels, and in 3D sets `r_shadows` to `off`, which prices the shadows at their level. It prints a table, largest cost first:

```text
prof_costs
feature                    CPU GPU (webgl2)
r_dbg_hud              +0.42 *    +0.47 *
r_dbg_drop_shadows     +0.08      +0.18 *
```

Each cell is the frame with the feature on less the frame with it off, in milliseconds. `*` marks a difference larger than the noise. Features share work, so the rows do not add up to the frame. A switch the player has already turned off is left out. `prof_costs 6` measures 6 rounds instead of 4.

The GPU columns compare each clock's total. Where the browser cannot time the GPU, the table says so and has no GPU column.

Every setting it changes is put back when it finishes, also after an error, and nothing is saved. The profiler's level is put back too.

`game.measureCosts(options)` does the same in code and resolves to the table. `costReport(table)` turns it into the lines above.

| Option | Default | Meaning |
| --- | --- | --- |
| `rounds` | `4` | Times each feature goes off and on again. At least 3 |
| `frames` | `20` | Frames measured each time |
| `settle` | `3` | Frames skipped after each change |
| `play(count)` | the game's loop | Draws `count` frames. It may resolve to each frame's length, which becomes a `frame` column |

## The snapshot

`{ version, level, frozen, sources, frames }`. `sources` describes each counter, gauge and table. `frames` is oldest first and leaves out the frame still open.

| Frame field | Meaning |
| --- | --- |
| `frame` | Its number |
| `start` | The clock's reading when it began, in milliseconds |
| `frameMs` | Its length, or `null` when nothing followed it |
| `cpuMs` | From its start to its end: what the main thread spent |
| `unaccountedMs` | The part of `cpuMs` that is in no zone |
| `truncated` | A buffer was full or the frame never ended, so something is missing |
| `zones` | `{ name, start, ms, depth }` in the order they began. `start` counts from the start of the frame |
| `counters`, `gauges` | Values by name |
| `tables` | Rows `{ name, count, value }` by table name |
| `gpu` | GPU times by clock: `{ totalMs, spans }` or `'unavailable'`. A clock that has not answered is absent |

A frame holds up to 2048 zones and a table up to 256 rows.

## Summaries

```ts
import { averageProfile, frameHint, summarize, compareSamples } from 'm2d-engine';

summarize(game.profiler.frameTimes());
compareSamples(before, after);
```

`summarize(samples)` returns `{ count, median, p95, p99, worst, spread }`, or `null` without samples. `spread` is the distance between the quarter and three-quarter points.

`averageProfile(game.profiler.snapshot())` returns the average frame: zones inside their parent, GPU times, counters, gauges and table rows. `prof_print`, the [overlay](#the-overlay) and the [benchmark](../contributing/benchmark) read it.

`frameHint(frames)` returns the [overlay](#the-overlay)'s hint for recorded frames: `{ limit, frameMs, cpuMs, gpuMs, ticksPerFrame }`, where `limit` is `'cpu'`, `'gpu'`, `'ticks'` or `'display'`. `gpuMs` is `null` when no clock timed them. `hintText(hint)` is the line the overlay shows.

`compareSamples(before, after)` returns `{ difference, noise, real }`. `difference` is between the medians, `noise` is the larger spread and `real` is whether the difference is larger than the noise. It returns `null` when either side has fewer than three samples.

## On the server

A match on [`m2d-server`](../guide/multiplayer#profiling-a-match) records each tick as a frame when asked: `match.capture()` returns the same snapshot, which `profileReport`, `averageProfile` and `profileTrace` read. A server with `debug` on also sends its ticks to the [overlay](#the-overlay) of any client that opens it.

## Without the engine's loop

A headless game or a [custom loop](../guide/game-loop#replacing-the-loop) marks its own frames.

| Call | When |
| --- | --- |
| `beginFrame()` | First in the frame |
| `endFrame()` | Last in the frame |
| `renderer.beginGpuFrame(profiler.frame)`, `renderer.endGpuFrame()` | Around everything drawn, so GPU times find their frame. A headless game has no renderer |
| `interrupt()` | In place of `endFrame()` when the frame drew nothing, or when the wait that follows is not part of play |

```ts
game.profiler.beginFrame();
game.step();
game.profiler.endFrame();
```
