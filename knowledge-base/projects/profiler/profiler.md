# Frame profiler

Goal: say exactly what a slow frame spent its time on, in 2D and 3D, and use it to make the examples faster. The tools are the means; the project is done when the bottlenecks they find are fixed. Roadmap line: "Frame profiler".

## Status

As of 15 Dec 2026, on the branch `profiler`, not merged:

- **The tools are done:** milestones 1 to 6 (phases 1 to 18), with the fixes milestone 3 found (2D batch storage, blur and label shadows, the 3D environment bake).
- **Milestone 7 is under way.** Done: the Windows frame gap (empty draws), depth tested early, shadow detail by cascade, multisampling and velocity as settings, surface textures as KTX2, the server's late ticks, `game.destroy()` twice, and the overlay's GPU span. Left: the rest of the 3D renderer track, the whole 2D track, and the backlog below them. The lot on the integrated Radeon is 49 ms a frame, still under the 30 fps floor.
- **Settled at the checkpoint after milestone 3** (owner, 15 Dec 2026): milestone 6 starts with phase 15, shader switches, since post effects were the largest costs found and only that phase prices the composite's effects. The branch merges when the project is done, fixes included; there is no rush. The remote is not pushed until then either (owner, 15 Dec 2026).
- **A second machine, 15 Dec 2026:** on Windows with an RTX 5080, `npm test` and the browser tier pass, and the benchmark has a baseline and phase 10's comparisons. The record has the numbers: the 2D fixes gain nothing there, and the 3D frame has time no timer names.

## Decisions

Agreed with the owner, 14 Dec 2026:

- **The fixes are part of this project** (owner, 15 Dec 2026): the tools exist to find real gains, and the bottlenecks they find are fixed here, as milestone 7, not left for later. The backlog is that milestone's list.
- **The M1 Max is the reference machine** (15 Dec 2026). The RTX 5080 is a second data point, never the reference.
- **Games play well on the integrated Radeon** (owner, 15 Dec 2026): it is the low end a change is checked against, beside the M1 Max.
- **Off by default, and off costs next to nothing.** No profiler check sits in a hot loop: a zone wraps a whole phase ("all entities"), never one entity. The finest check is one per batch submitted or label rasterized. Per-class timing is a second version of the entity loop, chosen once per tick.
- **It ships in production builds.** A slowdown is often only seen there. Revisit a separate debug build when the engine is mature and has many active developers.
- **Every rendering feature can be switched off to see its cost**, the hard ones included: those come last, in milestone 6, and are part of the plan. A switch skips the work; setting a strength to zero is not a switch (`r_film` does that today, and its shader pass still runs).

Proposed in the design, and open to change until their phase starts:

- **One recorder, many readers.** The overlay, the trace export, the benchmark and the MCP tool read the same recorded frames. None of them measures on its own, except the benchmark on commits older than the recorder.
- **Sources and readers do not know each other.** A source registers its zones, counters, gauges or tables by name, and a reader shows whatever is registered. A source added later appears everywhere without a reader changing.
- **Three levels, in a `prof` cvar that is never saved.** `0` keeps one frame-time number a frame; `1` records CPU zones, counters and GPU spans; `2` adds cost per actor and constraint class.
- **Perfetto is the timeline viewer.** We export its trace format and build no timeline of our own.
- **Debug switches are `r_dbg_*` cvars**, never saved and never in the settings menu. The `r_*` cvars that exist stay the player's settings.

### Invariants

Each gets a test in the phase that introduces it.

| Question | Answer |
| --- | --- |
| Who owns the data | The recorder. Readers get copies or read-only views |
| Who writes | Engine code, through zones and counters; renderers, through GPU spans |
| May the simulation read it | Never. A profiled run and an unprofiled run end in bit-identical state |
| What exists while it is off | The frame-time ring and nothing else: no zone buffers, no GPU queries, no profiling readbacks |
| What persists | Nothing. Every load starts at level 0 |
| A GPU result arrives late | It joins the frame it was recorded in, by frame number. If that frame has left the ring, it is dropped |
| The browser cannot time the GPU | The span reads "unavailable", never 0 |
| A buffer is full | The frame is marked truncated. It is never silently short |

### What the code does today

Read on 14 Dec 2026; nothing here has been measured.

- FPS is a one-second average, the readout's milliseconds are `1000 / fps`, and its graph plots those averages. A single slow frame is invisible.
- `gpuMs` in 3D runs from the cull pass to the primary view's composite. It leaves out the environment bake, which is encoded before it, and the HUD, which is a WebGL2 renderer on a second canvas. 2D has no GPU time.
- The 3D renderer takes its timestamps and reads its statistics back every frame, whether or not anything shows them.

## Plan

Seven milestones, each a layer on the ones before it (owner, 14 Dec 2026; the rule is in [[working-style]]). A phase uses only what earlier phases or the engine already have, and never reopens an earlier phase to finish it. **Uses** lists the earlier phases it stands on. One commit per phase, with its tests and its docs page. Sizes are relative: S, M, L.

| Milestone | Phases | What exists afterwards | Status |
| --- | --- | --- | --- |
| **1. Foundation** | 1 Recorder; 2 Renderer contract | Somewhere to put every measurement, and the way renderers report theirs | Done |
| **2. Instrument the frame** | 3 CPU zones; 4 Counters; 5 3D GPU spans; 6 2D GPU spans and the HUD; 7 Class costs | Every measurement of a frame, CPU and GPU, 2D and 3D | Done |
| **3. Measure and investigate** | 8 Benchmark; 9 Comparing commits; 10 Investigation | Repeatable numbers, a baseline, and where the slowdown came from | Done |
| **4. Price each feature** | 11 Pass switches; 12 Automatic costs | What each rendering feature costs | Done |
| **5. Everyday tools** | 13 Overlay; 14 Export and the MCP tool | A tool anyone can open when a game feels slow | Done |
| **6. Full coverage** | 15 Shader switches; 16 Render target switches; 17 GPU memory; 18 The server | Everything can be switched off and measured | Done |
| **7. Fix what was found** | A baseline, then one phase per backlog item in four tracks (below) | The examples faster, each fix measured on the RTX 5080 and the integrated Radeon (and the M1 Max when at hand) against the last phase or milestone | Under way |

**Checkpoint after milestone 3.** The investigation decides which fixes to make and which phase of milestone 6 comes first. It does not change the order of the layers.

### Milestone 1: foundation

**Phase 1. The recorder (L).** Data only: no engine code is timed yet and nothing is drawn.
- A ring of recent frames (300 to start) in preallocated arrays. A frame holds nested zones (`begin(id)`, `end(id)`), counters, gauges (values that stand between frames) and tables (rows by name, with a count and a value).
- GPU spans can be added to a frame after it ended, by frame number and by clock, since two renderers can draw one frame.
- The `prof` cvar with levels 0 and 1. Buffers are made when recording starts and released when it stops. True frame times are kept at every level.
- Freezing the ring, by hand or when a frame passes a budget, with the frames before it kept.
- A plain-data JSON snapshot. Over it, the arithmetic every reader needs: median, p95, p99, worst, and whether two sets of samples differ by more than their spread.
- The clock is passed in, so a headless game can record.

*Uses:* none.

*Done when:* each invariant that does not concern a renderer has a test, with made-up zones and spans; a planted spike freezes the ring; the determinism suite passes with recording on.

**Phase 2. The renderer contract (M).**
- What every renderer answers: GPU timing on or off, named spans for a frame number on a named clock, or "unavailable".
- Who is reading: a list of askers, which the expanded readout and the tests join. Phase 5 is where the 3D renderer starts to obey it.
- Both backends implement it, answering "unavailable" for GPU spans. The test renderer reports scripted spans, so everything above this layer can be tested without a GPU.

*Uses:* 1.

*Done when:* the conformance suite covers the contract for both backends, and scripted spans land in the right recorded frames, late ones included.

### Milestone 2: instrument the frame

Sources only. Each phase is checked through the snapshot, so none waits for a reader.

**Phase 3. CPU zones (M).**
- Simulation: input, intents, navigation, entities, rules, physics, and the number of ticks in the frame. Up to six catch-up ticks can run in one frame.
- Presentation, both dimensions: event dispatch, camera, entity updates, UI update, world draw, UI draw, overlays.
- 2D: sorting, each tile layer, entity draws, batch submission, text rasterizing.
- 3D: model streaming, filling the frame, shadow planning, uploads, instance layout, encoding, submit. Animation advances inside the entity loop, so it is counted in filling the frame, and phase 7 separates it.
- Unaccounted time is a row of its own, so a missing zone shows.

*Uses:* 1.

*Done when:* a delay placed in any one zone shows in that zone and its parents and nowhere else, in a 2D and a 3D test game.

**Phase 4. Counters (M).**
- 2D: batch breaks by cause (texture, blend, gradient, clip, drop shadow, buffer full, target change), drop shadows drawn, labels rasterized, shadowed lights and casters, bytes uploaded.
- 3D: draw lists re-recorded and why, shadow passes by kind, point-shadow faces redrawn, environment bakes, bytes uploaded, models streamed.

*Uses:* 1.

*Done when:* each counter has a test that provokes exactly that cause, and the 2D break causes add up to the batches drawn.

**Phase 5. 3D GPU spans (L).**
- Environment bake, cull and clusters, each kind of shadow, main, each post stage, and extra views as a group. A whole-frame span is kept, since passes can overlap and their sum can differ from the total.
- The timestamps and the statistics readback the renderer takes every frame today move behind the contract's askers.

*Uses:* 1, 2.

*Done when:* a test shows every pass the renderer encodes belongs to a span; with nobody asking, no query set is created and nothing is mapped; an adapter without timestamps reports "unavailable".

**Phase 6. 2D GPU spans and the HUD (M).**
- Five segments one after another: world, lights, post, UI, overlays. WebGL runs one elapsed-time query at a time, so they cannot nest.
- Results from a disjoint period are dropped.
- The HUD over a 3D game is drawn by the same WebGL2 backend, so it is timed by the same code, on its own clock beside the WebGPU spans.

*Uses:* 1, 2.

*Done when:* the conformance suite covers the 2D backend with and without the timer extension, and a 3D game reports its HUD.

**Phase 7. Class costs (M).** Level 2 of `prof`
- Time and count per actor and constraint class, in fixed updates, updates and draws, and per animated model in 3D, as tables. They come from a second version of the entity loop.
- Its table says that the mode itself slows the frame.

*Uses:* 1, 3.

*Done when:* a planted slow constraint tops the table, the entity loop at levels 0 and 1 is unchanged, and the determinism suite passes at level 2.

### Milestone 3: measure and investigate

**Phase 8. The benchmark (L).** `npm run bench`
- Plays fixed scenes in the GPU Chrome with a fixed seed and resolution and no input, uncapped from the display's refresh rate, one frame at a time. First set: the showcase, one lit 2D level (the facility), the yard and the yard's lot.
- Feeds the page a synthetic frame clock, so each frame runs the same number of ticks however fast the machine is.
- Serves the page cross-origin isolated, for finer browser timers.
- Reads the recorder's snapshot from the page. The build adds a line to the engine's source that hands over the game, so no example needs a `?debug` handle and commits from before the benchmark work too.
- Can also time frames from outside, around the page's animation-frame callback, which needs nothing from the engine.
- Warms up, repeats each scene, and reports the summary with the spread between repeats as the noise floor. Results are JSON files, with the machine and GPU adapter named.
- Uses the models already built. When one is missing it says which, and `npm run build-assets` fetches and compiles it before a run, never during one. It refuses a software GPU unless told otherwise.

*Uses:* 1, and the sources of 3 to 7.

*Done when:* two runs of the same commit agree within the noise floor; a deliberate 1 ms delay is detected, by the recorder and from outside; and unaccounted CPU time is under 5% of the frame in all four scenes.

**Phase 9. Comparing commits (M).**
- Compares two result files, and calls a difference real only above the noise floor. A stored baseline is one such file.
- `npm run bench -- --compare <commit>` makes both files from separate checkouts, interleaved so a warming machine affects both alike. A commit older than the recorder is timed from outside, and only that number is compared.
- Assets are the job of whoever compares (owner, 14 Dec 2026): copy the built ones into both checkouts. The harness only names a file that is missing.

*Uses:* 1, 8.

*Done when:* it finds a slowdown planted in a scratch commit, reports none between a commit and itself, and has compared the engine before phase 1 with the engine now, recording off. Any cost above the noise floor is removed before moving on. Later phases that add hooks repeat that comparison.

**Phase 10. The investigation (M).** This phase produces findings, not features.
- Record the baseline for all four scenes.
- Compare against older commits to find where frame times rose. Candidates: before and after the TypeScript conversion, the Canvas removal and the engine-surface work.
- Measure the suspects from reading the code, each with what already exists:

| Suspect | Measured with |
| --- | --- |
| The 3D environment re-bake, about 90 small passes whenever the sun or sky changes, so possibly every frame of a day/night transition | Its GPU span and counter, in a run that plays the transition |
| The 3D statistics readback while nothing showed it | The commits before and after phase 5 |
| The frame object and entry lists rebuilt every 3D frame | CPU zones |
| The 2D entity list copied and sorted every frame | CPU zones |
| Labels that change every frame | The text zone and counter |

- Each fix is its own commit, with before and after numbers.

*Uses:* 3 to 9.

*Done when:* the record names what got slower, when and by how much, or shows that nothing measurable did, and every suspect in the table is confirmed or cleared with a number.

### Milestone 4: price each feature

**Phase 11. Pass switches (L).**
- The contract: a renderer lists its features as switches. A switch says when it has taken effect, since some will have to compile first, and which other features go off with it. The existing `r_*` switches are listed too.
- Work that skips a pass or a group of draws. 3D: sky, opaque meshes, transparents, particles, point and spot lights, environment re-bakes. 2D: lights, light shadows, bloom, blur, drop shadows, text, tile layers, particles. Both: the HUD.

*Uses:* 2, and the counters and spans of 4 to 6 to prove the work is gone.

*Done when:* a test per switch shows its passes or draws are gone and come back; with every switch at its default the frame is unchanged; the renderer contract says a new feature ships with a switch; and the benchmark, recording off, finds no cost against the commit before the phase (phase 9's rule for hooks).

**Phase 12. Automatic costs (M).** `prof_costs`, which the benchmark can also run in its page
- Pauses the simulation, then alternates each listed switch off and on, waiting until it has taken effect and skipping the frames right after.
- Compares CPU and GPU milliseconds, never FPS. On the GPU it compares each clock's total: passes overlap on Apple's GPU, so spans do not add up to it. Where the GPU cannot be timed, the game says so and the benchmark uses its frame, which is CPU and GPU one after the other.
- Adds a run at a lower `r_resolution`, to show whether filling pixels is the limit. In the benchmark, at a window's real size (`--view`): a fifth of a Retina window's pixels hid circuit's 19 ms of fill.
- Prints a ranked table with the noise level, and says the rows do not add up to the frame.
- Restores every setting, also after an error, and writes nothing to storage.

*Uses:* 1, 5, 6, 8, 11.

*Done when:* a pass made deliberately expensive ranks first, a feature the scene does not use reads as no cost, stored settings are identical before and after, and the record has the table for every benchmark scene. That includes drop shadows, which no zone isolates and which the backlog says still use screen-sized targets.

### Milestone 5: everyday tools

Readers only. Neither phase adds a measurement.

**Phase 13. The overlay (M).**
- A stacked frame graph, the CPU and GPU breakdown, counters, gauges and tables, and a hint: CPU-bound, GPU-bound, or catching up on ticks. A frozen ring can be stepped through.
- The F3 readout shows true frame times in place of `1000 / fps`.
- Rows are averaged over many frames (`averageProfile`, the numbers `prof_print` prints): the browser's 0.1 ms timer step leaves one frame's class rows mostly zeros.
- Built from the engine's UI, loaded on first use, with its own cost in a zone of its own.

*Uses:* 1, and the sources of 3 to 7.

*Done when:* it reads correctly in a 2D and a 3D game on a desktop and a phone-sized view, the hint is right for a scene forced into each of the three states, and one slow frame shows in the readout as the worst.

**Phase 14. Export and the MCP tool (M).**
- `prof_capture` and `prof_export` write a trace Perfetto opens. Optionally the same zones appear in Chrome DevTools, beside garbage collection and function-level detail.
- WebGL segments have lengths and no start, so the trace lays a 2D clock's segments end to end from the frame's start. 3D spans keep their overlap.
- `profile_scene` in the editor's MCP server runs a scene and returns the breakdown, class costs included, averaged as the overlay averages them.

*Uses:* 1, and the sources of 3 to 7.

*Done when:* an exported trace opens in Perfetto with CPU zones, GPU spans and counters on the right frames, and an agent can find a planted slow constraint through MCP alone.

### Milestone 6: full coverage

Planned work that comes last because the rest is useful without it (owner, 14 Dec 2026). Phases 15 to 18 do not depend on each other, so the investigation can reorder them. Each adds a source or a switch to a list that readers already show, so none changes an earlier phase.

**Phase 15. Shader switches (L).** Features that are part of a larger shader:
- 3D: normal maps, reflections, fog, film effects.
- 2D: vignette, grading, grain, distortion, and the composite's other effects.
- Each uses a second version of the shader without the feature, compiled when it is first switched off. The default shader does not change.

*Uses:* 11, 12.

*Done when:* each switch has a test that the feature's code is absent from the shader in use, nothing extra is compiled until a switch is used, and `prof_costs` prices them unchanged.

**Phase 16. Render target switches (M).** 4x MSAA, and the main 3D pass's extra targets (normal and depth, velocity)
- Changing one rebuilds the pipelines and targets that depend on it. The post stages that read a missing target go off with it, and the switch says so.
- [[upscaling]] needs the main pass without MSAA too, so whichever project gets there first builds it for both.

*Uses:* 11.

*Done when:* each switch can go off and on in a running game with no GPU validation error, and the frame afterwards matches the one before.

**Phase 17. GPU memory by owner (M).** Textures, geometry, render targets and buffers, in 2D and 3D, as gauges, with the largest items named in a table.

*Uses:* 1.

*Done when:* creating and freeing a known texture moves the right row by its size, and a level that is loaded and left returns to the starting total.

**Phase 18. The server (M).** The match worker records ticks with its own clock: the simulation zones, replication, and how late each tick runs. Off by default, as in the browser. A capture is the same snapshot, so the export reads it.

*Uses:* 1, 3, 7, 14.

*Done when:* a slow constraint planted in a running match is named from the server's own capture, and a match with recording off ticks as before.

**A CI workflow was phase 19, and is dropped** (owner, 15 Dec 2026). Comparing on every push costs more than it catches here. The benchmark and `--compare` are run by hand when a milestone closes.

### Milestone 7: fix what was found

The [backlog](#backlog) is the list. Each item is a phase. Fixes stay uncommitted while the hunt goes on, and are committed when the owner says (owner, 15 Dec 2026). A finding is not fixed until a number shows it.

**How each phase runs.**

1. **Reproduce.** Measure the item on the scene and GPU where it is largest, with `npm run bench -- <scene> --out` (and `--costs` where a switch prices it). That run is the "before".
2. **Name the cause.** Write the hypotheses down first, each with the number it predicts. Then narrow with what the profiler gives: switches and `prof_costs`, a picked frame in the overlay, a capture opened in Perfetto, `prof_memory`, and the server's `tick late`. Where the recorder cannot see (the driver, the compositor, a timer), record Chrome's own trace with its GPU categories over CDP. Where a count is in doubt, read the GPU's own numbers back: the indirect arguments say exactly what the cull put in each pass and group. A temporary probe in a scratch copy of `bench/src/run.ts` or the renderer, restored after the run, is how both were done in milestone 7. A cause is named when a change made only to test it moves the number by about what it predicted. Lining up with the number is not enough.
3. **Fix at the right level.** The engine fixes what any game would meet; the example fixes only what is its own. Add a test that fails without the fix, and update the docs page that covers it.
4. **Measure the fix.** `npm run bench -- --compare <before> <after>` on the RTX 5080 and the integrated Radeon (and the M1 Max when at hand), where "before" is the last phase or milestone, not each commit: there are too many commits to measure every one (owner, 15 Dec 2026). A gain counts only beyond the noise. Record the numbers, and record a failed attempt with why, so nobody tries it again.
5. **New findings join the backlog**, and the order is checked again.

**The baseline.** Every bench scene, with `--costs`, on both GPUs, at the commit milestone 7 started from (`89a6d49`) and at its end, compared in one run. That comparison says what the whole milestone gained. It was planned as phase 0 and not recorded; the owner accepted running it once milestone 7 is done (15 Dec 2026). In future projects, fixes are checked against the baseline as well as against the last phase.

**Four tracks.** Items that touch the same files are one track, done in order. Tracks touch different files.

| Track | Phases, in order | Files |
| --- | --- | --- |
| **3D renderer** | Done: the Windows frame gap (empty draws), depth tested early, shadow detail by cascade, multisampling and velocity as settings, levels cross-faded at a line, the lot's trees with levels, the fence's levels, ground cover's draw distance, shared level parts, frame pacing, lamp shadows that fade. Left: the vertex shader's previous-frame maths (2.7 ms); the sun's far cascade; models that never thin (plastic_crate_03 at 6,500 triangles, potted_plant_02 at 3,100, the street lamp at 900); the lot's sparse grass layout; the `instances` and `remap` buffers; shadow maps on demand | `webgpuRenderer.ts`, `renderers/shadows.ts`, `webgpu/` |
| **Surface textures** | Done: the scenes' surface sets as KTX2, and the 2048 image traced. Left: the backlog's KTX2 sizes and the editor's import | `editor-host/src/pipeline/`, `examples/scripts/`, the scene's texture loading in `core/scene.ts`, the yard's scenes |
| **2D** | Not started: the showcase's draw hooks; drop shadow targets sized to the shape; the facility's entity sort | `examples/src/showcase/`, `renderers/webgl/`, the 2D draw list |
| **Small and server** | Done: the server's late ticks (Windows only: no macOS or Linux machine is at hand); `game.destroy()` twice; the overlay's GPU span in a foreground Chrome | `server/src/matchWorker.ts`, `core/m2d.ts`, `ui/profilerOverlay.ts` |

The cost hint in the settings menu stays deferred until the owner asks.

**What can run in parallel.** Code can be written in parallel; GPU timings cannot. Two sessions benchmarking at once disturb each other's numbers, and the integrated Radeon shares the CPU and memory with everything else.

- **This session takes the 3D renderer track.** It is the largest gain, and it is all GPU timing. It also owns the benchmark: every "before" and "after" in step 4, from any track, runs here, one at a time, on a quiet machine.
- **Surface textures runs beside it.** Its result is bytes, which load does not change; its file loads are counted, not timed. It keeps the rule of one model build at a time, and caps its encode threads.
- **Small and server runs beside it.** The server's lateness (9 ms) is far above load noise, and the other two items are a test and one check.
- **2D starts once the 3D track's measuring is done**, or runs beside it while its steps 1 to 3 need only CPU zone times read in a quiet moment. Its final numbers wait for the benchmark queue either way.
- **Each parallel session works in its own worktree and branch.** It commits each phase with the owner's approval and merges into `profiler`. Two edges are shared: `core/scene.ts`, where surface textures meets the 2D draw list (whichever lands second rebases), and the backlog, where each session adds only its own entries.

**Done when:** the baseline comparison is recorded, and every backlog item above the cost hint is fixed and measured, or recorded as not worth fixing with the number that says so. There is no frame-rate target to stop at: while a bottleneck shows a gain, it is fixed (owner, 15 Dec 2026). The floor is 30 fps for the lot on the integrated Radeon; below that the milestone is not done.

**Big bites first** (owner, 15 Dec 2026): the largest costs come before small ones; a fix worth a millisecond or two waits until the large costs are taken.

**Work pragmatically** (owner, 15 Dec 2026): long jobs run in the background while other work goes on, and independent ones run together, unless they are GPU timings, which share the machine.

### Open questions

| Question | Settled in |
| --- | --- |
| Whether the Node GPU tests offer WebGL timer queries on Linux too. macOS and Windows do (Windows, 15 Dec 2026) | The first run there |

## Backlog

Milestone 7's list: what is left to gain, largest first where there is a number (owner, 14 Dec 2026: "note this down"). Any other bug, bottleneck or unoptimized code met while working, in any phase, goes here too (owner, 15 Dec 2026). The entries above phase 16's were validated in earlier sessions:

- **The showcase's `draw hooks`: 4.9 ms of CPU a frame**, mostly its own drawing code submitting every primitive. On the RTX 5080 it is most of the frame.
- **The lot holds 827 MB of GPU memory** (phase 17, RTX 5080): textures 470, render targets 139, geometry 117, buffers 101. Surface textures as KTX2 should bring the textures to about 197 MB, predicted from a copy of the lot without its models; the full lot is not yet measured. What is left is below.
- **The editor's texture import leaves a JPEG** (`packages/editor-host/src/assets.ts`, `type: 'textures'`): it fetches the colour map only, as a JPEG, so a project's imported surface is RGBA8 on the GPU and has no normal or `arm` map. It could fetch the three maps and encode them with `encodeImages`, as the yard's build does.
- **A surface map's KTX2 file downloads larger than its JPEG**: the lot's 60 are 50 MB against 45, the UASTC normal and `arm` maps being most of it. ETC1S for `arm`, or a lower UASTC level with rate-distortion, would trade a little quality for the bytes.
- **3D shadow maps take 93 MB from the start, in any scene**: sun 64 MB (2048x2048x4), spot 16 MB, point cubes 9 MB, made at init whether or not a light casts. Made on demand, or sized by the quality level, the yard and every 3D scene without those lights would not pay it.
- **The lot's `instances` buffer is 42 MB and `remap` 15 MB.** Both grow to a capacity and never shrink; how many instances need that much is not yet known.
- **A throttled page's GPU times are not marked as such.** In a hidden pane about 20 ms lands in the last 2D span that draws, and the overlay's hint then reads the frame as GPU-bound. The overlay could say the page is throttled instead of trusting the number; `document.visibilityState` won't tell it, since the app's hidden pane reports `visible`.
- **Lot on the Radeon is still 49 ms a frame, 36.2 of it GPU** (after draw skipping, early depth and shadow detail): the main pass about 22 ms and the sun's cascades 7.8. Phase 12 priced its shadows at 31 ms, opaque meshes 25 and lights 14 before those fixes. The third cascade still draws 1.77M triangles, mostly at the coarsest level or from models with one level; the far cascades redrawn on alternate frames would cut it further.
- **The lot's main pass on the Radeon, 21.9 ms, is mostly geometry** (probes, 15 Dec 2026): at 1/16 of the pixels it is still 13.6 ms. Trees are 9 ms of it (6.5 at a quarter of the pixels) and 1.1M of the 2.7M triangles in view: level 1 282k leaves and 193k wood, level 2 282k and 200k. Leaf cards are 2 vertices a triangle. Cut-outs as a whole are 11.3 ms, but drawing them without `discard` saves only 2.7. In the vertex shader, last frame's position (for velocity) costs 2.7 ms and the wind 1.6; levels of detail twice as coarse save 5.4. `fence_panel` is drawn blended at level 0, 3k triangles a panel, 333k in view.
- **Trees, decided** (owner, 15 Dec 2026): not thinner levels. Coarser tree levels were tried in the 3D work and looked wrong (leaves off their branches), so detail was raised, and far trees already read bare. Instead: impostors for distant trees; every level switch, impostor or mesh, cross-fades with a dithered (checkerboard) blend rather than popping; and look for open, high-quality tree models built for levels of detail, ideally with them out of the box.
- **Far vegetation is drawn as full meshes** (owner, 15 Dec 2026). Games draw distant trees and shrubs as impostors: a few simple shapes or a camera-facing card with a baked texture. The compiler already reduces trees to 1% in five levels, so the gain is smaller than first thought; what an impostor level would save is not yet measured. The engine level: a model's last level of detail as an impostor the pipeline bakes, with a switch.
- **The lot redraws four point shadow faces every frame**, though its lamps and props stand still: something in range counts as moved or skinned (`castersNear`'s `dirty`). About 2 ms of the Radeon's GPU.
- **Skipping empty draws costs the lot 1.1 ms of CPU a frame** (`#hideEmptyGroups`, about 8,000 blocks and 7,000 cells). Caching the blocks' verdicts while the camera and lights hold still, or a coarser first level, would take most of it back.
- **Yard's frame on Windows is 3.4 ms more than CPU and GPU together** with only 146 draws, about the same at 320x180: a floor that is neither draws nor pixels. Chrome's trace over CDP (`gpu`, `gpu.dawn`) would say where.
- **Dawn's work in Chrome's GPU process is invisible to the recorder**: it is neither the page's CPU nor inside a timestamp. It was 6 ms of the lot's frame on the RTX 5080. Only Chrome's trace shows it; the bench's `frame` against `CPU` plus `GPU` is the hint.
- **Drop shadows of shapes and sprites, and of labels whose transform scales them,** still clear and blur targets the size of the screen. Targets the size of the shape would do. Thirteen label shadows cost circuit 5 ms before labels kept their own.
- **`sort entities` in the facility: 0.37 ms of CPU**, the 2D list copied and sorted every frame.
- Milestone 4's switches price every other feature, which says what is next.
- **A cost hint in the settings menu**, as modern games show beside each graphics option (owner, 15 Dec 2026: later). `prof_costs` measures what it would show.

## Record

### Phase 1, the recorder (14 Dec 2026)

`core/profiler/profiler.ts`, `summary.ts`, `game.profiler`, and the cvars `prof`, `prof_freeze` and `prof_budget`. Decisions a later phase meets:

- **A frame's length runs from its start to the next one's**, read from the profiler's own clock. The slow frame and its zones are then the same frame, and a benchmark that feeds the loop a synthetic frame time still measures real time.
- **A gauge is a function the recorder calls**, once as each recorded frame ends. Its owner keeps the value, so nothing is stored or written while recording is off.
- **The wait behind a hidden page, a skipped editor frame or the first frame is not a frame's length.** Otherwise every switch of tabs would be the worst frame and trip the budget.
- **GPU times carry a measured total** beside their spans, and a span may have no start, since WebGL measures lengths only.
- **Unfreezing empties the ring**, so no reader averages across the gap.

### Phase 2, the renderer contract (14 Dec 2026)

`beginGpuFrame`, `endGpuFrame`, `gpuClock`, `gpuAskers` and `reportGpuTimes` on `BaseRenderer`, with `test/conformance/gpuTiming.ts` over both backends and the recording renderer. Decisions a later phase meets:

- **The engine brackets the whole frame**, from `clear` to the last overlay. The HUD is several screen passes and `endFrame` is never called on a backend that draws only the HUD, so neither says where a frame's GPU work ends.
- **An asker is asked once a frame whether it wants times.** A reader that subscribed and forgot to leave would keep the GPU measured for good.
- **The 3D renderer shares its askers with its HUD backend**, so a 3D game answers on two clocks.
- **The recorder goes on asking while frozen**, because the last frames' times are still on their way.
- **The suite waits for late answers** and accepts times or "unavailable", so phases 5 and 6 pass it as it stands and add tests of their own spans.
- Still as before: the 3D renderer takes its timestamps and reads its statistics back every frame. Phase 5 moves them behind the askers.

### Phase 3, CPU zones (14 Dec 2026)

`engineSources.ts` (`game.zones`), `webgl/sources.ts`, `webgpu/sources.ts`, `test/gpu/engine/profiledFrame.test.ts`. Decisions a later phase meets:

- **Whole phases use `measure(zone, work)`**, so the loop still reads as a loop. `begin` and `end` are for the per-batch site.
- **A renderer has a profiler of its own until a game attaches one**, so it never asks whether there is one.
- **Each batch is a zone**, so a frame holds 2048 of them (about 7 MB while recording). A frame with more is marked truncated.
- **The zone test uses a clock that moves only where it is told**, so a delay must land in exactly one path. A new zone adds its row there.

### Phase 4, counters (14 Dec 2026)

Counters in `webgl/sources.ts`, `webgpu/sources.ts` and `engineSources.ts`, tested in `test/gpu/engine/profiledCounters.test.ts`. Decisions a later phase meets:

- **Every batch names what ended it**, as an argument `Batch.flush` requires, so a new flush cannot be left out of the sum. The plan's "target change" became `end of pass`: nothing else changes the target with a batch open.
- **All uploads go through `sources.uploaded(bytes)`**, and the test compares it with what the GPU calls were given.
- **A dropped draw list remembers why** until its pass records again.
- **A streamed model lands between frames**, where nothing is recorded, so the next frame counts it.

### Phase 5, 3D GPU spans (14 Dec 2026)

`webgpu/gpuTimer.ts` (tested in `test/gpuTimer.test.ts` without a GPU and `test/gpu/webgpu.timing.test.ts`). Decisions a later phase meets:

- **Every pass has its own pair of timestamps**, spread into its descriptor by `sources.gpu.pass(name)`. Passes of one name are one span. The test reads the descriptors, so a new pass without a name fails it.
- **A span and the total are busy time**, the union of their passes. First start to last end would count the GPU waiting for the CPU between submits.
- **Query set and buffers go when nobody asks.** The statistics readback goes with them, so `drawn`, `casters` and `triangles` are `null` then, and `primitives` is the instance count.
- **`gpuMs` is gone from the statistics.** The readout is an asker and shows the answer.
- A pass the GPU left unstamped makes the frame "unavailable".

### Phase 6, 2D GPU spans and the HUD (14 Dec 2026)

`webgl/segmentTimer.ts`, tested in `test/gpu/webgl.timing.test.ts`. Node's ANGLE offers the timer extension, so the tests read real times. Decisions a later phase meets:

- **Segments are contiguous**, so they add up to the total. What is drawn before the first name, the clear, belongs to the first segment.
- **The engine names its screen passes**: `beginScreenFrame(part)` is `'UI'` or `'overlays'`, because a backend cannot tell them apart.
- **A disjoint period spoils every frame still on its way**, since reading the flag clears it. Those frames answer "unavailable".
- **A frame whose segments are all 0 is "unavailable"**: a timer without counter bits answers 0 for everything.
- **Extra 2D views are not timed.** Each is a renderer of its own with a context of its own.

### Phase 7, class costs (14 Dec 2026)

`classCosts.ts` (`game.classCosts`), tested in `test/gpu/engine/classCosts.test.ts`. Decisions a later phase meets:

- **A constraint is timed by replacing its hook for the length of its entity's turn**, then putting it back. `entity.ts` has no second version, and an actor that overrides `fixedUpdate` is timed like any other.
- **Rows are exclusive.** A constraint's time is not its actor's, so a phase's rows add up.
- **Rows carry the registered name**, because a minified build renames classes.
- **An entity without art draws no constraints in 2D** unless it is a tool. That is how the engine already was, and it surprised the test.

### Milestone 2 in a real browser (14 Dec 2026)

Checked in the app's built-in browser on the owner's Mac, on the scroller's lane and the yard's lot: no frame truncated, under 0.1 ms of CPU time in no zone, and every settled frame answered on each clock. Findings for milestone 3:

- **`performance.now` steps 0.1 ms on our pages**, so one frame's class rows are mostly zeros. A reader (the overlay, the MCP tool) averages rows over many frames. Pages served cross-origin isolated get a finer clock, which the benchmark should use.
- **A throttled page still reports GPU times, but slower ones**, perhaps because the GPU clocks down. A hidden browser pane draws about 3 frames a second. A benchmark checks its frame rate before it trusts a number.
- **On Apple's GPU the passes overlap**, so the 3D spans add up to far more than the total. The total is the number to compare.
- **Leads, from single short recordings and not yet conclusions:** the lane spent about 16 ms of GPU time a frame, most of it in `world`, in about 190 batches, over half of them ended by a texture change. The lot spent 9 ms on the world and 7 ms on the HUD, 5 of them in `overlays`. Its largest CPU cost was physics, at 2.8 of 4.7 ms.
- **Chrome's software GPU needs a third of a second for its first 2D frame**, so a GPU timing test paces its frames and waits by time, never by a number of frames.

### `prof_print`, ahead of the overlay (14 Dec 2026)

The owner could start a recording but not read it: `game` is no global, and each demo exposes it under its own name or not at all. `prof_print` (`report.ts`) prints a snapshot in any game's console. **A tool is reached through the game's console, never through DevTools globals.** The overlay of phase 13 can show the same report's numbers.

### Phase 8, the benchmark (14 Dec 2026)

`packages/bench`, documented in `docs/contributing/benchmark.md`. Decisions a later phase meets:

- **A frame starts when the GPU has finished the one before.** Uncapped frames outran the GPU and Chrome blocked the page at random: the same frame took 0.4 to 7 ms of CPU, and no GPU timer answered. One at a time it takes 0.61 to 0.79 ms. `frame` is therefore the CPU and the GPU one after the other, not the frame rate a player gets.
- **The bench builds a checkout itself, with today's Vite and that checkout's config**, and adds the line that hands over the game. The server falls back to the source folder for files a build does not copy.
- **Each visit is measured with the recorder off first**, from outside, then with it on.
- **The WebGL2 timer missed most of the frame while batches overwrote their buffer**: 39 of 174 ms in the showcase, 17 of 82 ms in the facility. Since phase 10 fixed that, the two agree in the facility (6.4 and 6.3 ms). A gap between them is itself a finding.
- **`GPU timers` is a zone.** It was the 6% of the yard's frame that no zone named.

### Phase 9, comparing commits (14 Dec 2026)

`packages/bench/src/compare.ts` and `checkout.ts`. Decisions a later phase meets:

- **A real difference is larger than both spreads and has no repeat of one side among the other's.** The spread of a few repeats is small by luck now and then.
- **Checked:** a commit against itself, four scenes, marked nothing. 0.3 ms planted in each tick of the yard was found as 0.29 ms, in the `simulation` zone.
- **The recorder costs nothing measurable while off.** `cb931e9` (before phase 1) against `b72cb85`, CPU: yard 0.752 to 0.722 ms, facility 2.647 to 2.655 ms.
- **A full run is slow, so it is for closing a milestone.** Work in between uses one or two scenes, `--repeats 3 --frames 30`.

### Phase 10, the investigation (14 Dec 2026)

**What was slow: every 2D batch overwrote the start of one 790 KB vertex buffer the GPU was still reading.** Giving each batch new storage (`f70f3e4`) fixed it. Frame in ms, M1 Max, 1280x720:

| Scene | Before | After | Compared |
| --- | --- | --- | --- |
| showcase | 181.8 | 11.8 | `cb931e9` and the fix |
| facility | 77.6 | 6.6 | `b72cb85` and the fix |
| yard (its HUD is 2D) | 8.7 | 5.5 | `cb931e9` and the fix |
| lot | 23.2 | 21.1, within the noise | `cb931e9` and the fix |

- The likely mechanism is ANGLE on Metal copying the whole buffer for each write. It was inferred from the fix, not traced, and no other GPU was measured.
- **It was not a regression of the recent work.** The write is in the WebGL2 renderer's first commit (`3a92803`, 23 Oct 2026). `84b945e` (before the Canvas removal and the TypeScript conversion) against `cb931e9` in the facility, yard and lot: no difference beyond the noise.

| Suspect | Verdict |
| --- | --- |
| 3D environment re-bake | **Confirmed.** Forced on every frame in the yard: frame 5.3 to 12.4 ms, CPU +0.6 ms, GPU span 2.3 ms. Measured as that worst case, not in a played transition. Fixed, below |
| 3D statistics readback | Cleared. Yard before phase 1 and after phase 5: 8.15 and 8.13 ms |
| 3D frame object and lists | Cleared. All of `fill frame` is 0.13 ms in the yard, 0.35 ms in the lot |
| 2D entity list sorted every frame | Small. 0.37 ms in the facility |
| Labels that change every frame | Cleared. 0.17 ms in the showcase, 0.6 labels a frame |

Baseline at `f70f3e4`, 3 repeats, frame and CPU in ms: showcase 11.56 and 4.94, facility 6.29 and 2.65, yard 5.38 and 0.80, lot 20.95 and 3.69.

### Circuit at 60 fps (14 Dec 2026)

The owner asked why an M1 Max plays `circuit` at only 60 to 70 fps. Its frame was 1.3 ms of CPU and about 19 ms of filling pixels. The benchmark missed it because its view had a fifth of a Retina window's pixels, so it now has `--view`, and `circuit` as a scene. Frame in ms at `1512x860@2`:

| Scene | Before (`777d0e8`) | After |
| --- | --- | --- |
| circuit | 20.1 | 6.9 |
| facility | 11.8 | 8.3 |
| showcase | 23.1 | 14.2 |

- **Post effects cost 8 ms, most of it bloom.** A wide blur read about 185 texels for each pixel, twice. Bloom and the `blur` effect now run on a target up to 8 times smaller, chosen so that the blur is still at least 4 texels wide there.
- **The HUD's text shadows cost 5 ms.** Each of 13 a frame cleared and blurred targets the size of the screen. A label now keeps its blurred shadow beside its texture. A label whose transform scales it, and every other shape, still goes offscreen: a later saving is targets the size of the shape.
- Multisampling costs nothing measurable here: off, 20.1 ms.
- `test/gpu/webglBlur.test.ts` holds both to the exact result, within 4 and 12 of 255.

### The 3D environment re-bake (14 Dec 2026)

A bake was 90 render passes and 90 new buffers. It is now one compute pass of 15 dispatches, one for each mip with all six faces at once, over buffers made once (`webgpu/environment.ts`). Baked on every frame of the yard it added 7.1 ms before, and nothing beyond the noise now (GPU span 2.3 to 0.18 ms).

- **The whole bake still lands on the frame that changed the sky.** Spreading it over frames would have made the light step and lag through a transition, and turned out not to be needed.
- **The baked light is the same:** read back before and after, for the procedural sky and a panorama, every texel within 0.001.
- **Under a panorama the sun and fog no longer cause a bake.** They change nothing in it.
- Not measured in a played day/night transition. Each frame of one costs at most this bake.

### A second machine: Windows, RTX 5080 (15 Dec 2026)

Ryzen 7 7800X3D, RTX 5080, Chrome 159; ANGLE on Direct3D 11 for WebGL2, D3D12 for WebGPU. The owner asked for it as a second data point for everything.

- **The suites pass here:** `npm test`, and the browser tier (312 tests). The benchmark could not check out a commit under Git Bash, whose `tar` is GNU tar and reads `C:\...` as a host named `C` (Windows' own bsdtar did not mind). `checkout.ts` now runs tar inside the folder with a relative path (`28aadc5`).
- **Node's ANGLE offers WebGL timer queries here too**, so the 2D timing tests read real times.
- **Neither 2D fix shows on this GPU.** Batch storage, `cb931e9` and `f70f3e4` at 1280x720: showcase 6.89 to 6.72 ms, facility, yard and lot within the noise. Blur and label shadows, `777d0e8` and now at `1512x860@2`: circuit 1.82 both, facility and showcase within the noise. The M1 Max gained 15x and 3x from them. So the batch cause is likely Metal's after all, and a fast discrete GPU hides fill costs a player's machine pays: a number from this machine alone clears nothing.
- **Here the showcase is bound by its CPU**: 5.5 of 6.8 ms, nearly all in `draw world`. That is the backlog's `draw hooks`.
- **The 3D frame is 3 to 10 ms more than its CPU and GPU times add up to**: yard 4.09 ms with 0.55 of CPU and 0.25 of GPU, lot 12.2 with 2.2 and 1.4. On the Mac the lot's parts did add up. In the backlog.

Baseline at `28aadc5`, 1280x720, 3 repeats, frame and CPU in ms: showcase 6.79 and 5.53, facility 3.26 and 2.49, circuit 1.63 and 0.74, yard 4.09 and 0.55, lot 12.17 and 2.24.

### The low end: the integrated Radeon (15 Dec 2026)

The 7800X3D's own GPU, 2 compute units of RDNA 2, enabled in the BIOS by the owner. Chrome draws on it for the benchmark alone with `M2D_CHROME_FLAGS="--use-adapter-luid=0,<low>"`, the id `chrome://gpu` prints; the switch takes the high and low parts in decimal, and the hex the registry shows selected nothing. Same Chrome, CPU and settings as the RTX 5080's baseline, so only the GPU differs.

| Scene | Frame | CPU | GPU | Most of the GPU |
| --- | --- | --- | --- | --- |
| showcase | 11.88 | 5.64 | 7.48 | world 4.2, post 1.9, lights 1.4 |
| facility | 5.04 | 2.54 | 2.67 | |
| circuit | 4.52 | 0.81 | 2.97 | post 1.8 |
| yard | 11.74 | 0.55 | 7.14 | main 3.8, sun shadows 1.6 |
| lot | 62.26 | 2.60 | 39.22 | main 22.7, sun shadows 12.0, point shadows 2.0 |

- **The lot is the one scene a low-end GPU cannot play**: 16 frames a second, from its thousands of props in the main pass and the sun's shadows. Phase 12's table for it is the first to read.
- **The unexplained 3D time grows with the GPU's**: the lot's frame is 20 ms above CPU and GPU together, against 8.5 ms on the RTX 5080. It looks like GPU work outside the timed passes, more than a late answer from the benchmark's wait.

### Phase 11, pass switches (15 Dec 2026)

`core/renderers/switches.ts`, `renderer.switches` and `whenSwitched()`, `game.renderSwitches`, the `r_dbg_*` cvars. Tested in `test/gpu/engine/renderSwitches.test.ts` and `test/conformance/switches.ts`. Decisions a later phase meets:

- **A switch is an object with an `on` field that the backend reads** once per pass or draw. The engine makes each an `r_dbg_` cvar, never saved. The engine owns two of its own: `hud` (the scene's UI, in 2D and 3D) and `tile layers` (2D).
- **Off is the frame of a scene that never used the feature.** The 2D test compares draw counts with that frame, so leftover work fails it. Three 3D switches cannot be held to that: no scene goes without a sky, and opaque and transparent meshes keep casting shadows.
- **What is left when a switch is off:** 2D lights still clear the light map to white when post effects run, and 3D environment rebakes keep the first bake.
- **3D lights go before anything plans for them**: the frame's lights are emptied as rendering starts, so their shadow passes and uploads go too.
- **`game.renderSwitches` lists the player's post-stage toggles too** (`r_taa`, `r_ao`, `r_dof`, `r_motionblur`, `r_autoexposure`, `r_bloom`). They are saved settings, so phase 12 must set them without writing storage: `cvars.set` saves them today.
- **Not listed:** `r_film`, a strength whose pass still runs (phase 15), and `r_shadows`, a level. A 3D game's HUD backend's own switches (text, drop shadows) are not exposed; `hud` covers the HUD whole.
- **Every switch applies on the next frame**, so `whenSwitched()` resolves at once. Phase 15's compiled shaders are the first to wait.
- Two switches broken on purpose (text, 3D particles) failed their tests.
- **The switches cost nothing measurable while on.** `8264465` against the phase, recording off, RTX 5080, 3 repeats of 30 frames: facility, circuit and yard, nothing beyond the noise. The yard's `frame` moved most, 4.11 to 4.42 ms, within its spread; its CPU and GPU did not move.

### Phase 12, automatic costs (15 Dec 2026)

`core/profiler/costs.ts`, `game.measureCosts()`, `prof_costs [rounds]`, `npm run bench -- --costs`. Tested in `test/costs.test.ts` (a scripted game) and `test/gpu/engine/costs.test.ts` (a real one, with one pass slowed on purpose). Decisions a later phase meets:

- **`cvars.set(name, value, { save: false })`** sets a saved setting without writing storage. The costs use it for everything they touch, and restore each in a `finally`.
- **A difference is real only when the two sets of samples are apart**: no sample of one side among the other's, as well as beyond the spread. Three rounds without that rule called ±0.08 ms real. `compareSamples` and the benchmark's `--compare` share it.
- **Besides the switches, two rows**: `r_resolution` at half (filling pixels) and, in 3D, `r_shadows` at `off` (the shadows at their level). A feature already off in the scene is left out and listed.
- **Each sample is a median of frames** of CPU, each GPU clock's total, and, in the benchmark, the frame itself. The table ranks by the largest difference.
- **The app's browser pane cannot send the console key**, so `prof_costs` was checked through the benchmark, which calls the same code.
- Two probes failed the tests: saving through the normal path, and not pausing.

Every scene, 1280x720, 4 rounds of 20 frames; the largest costs in ms of frame (GPU in brackets), * only where real:

| Scene | RTX 5080 | Integrated Radeon |
| --- | --- | --- |
| showcase | particles 0.63 (CPU 0.41), text 0.58 (CPU 0.22) | half resolution saves 2.5 (3.3), bloom 1.4 (1.5), lights 1.5 (1.4), particles 1.1 (CPU 0.64), text 0.6 |
| facility | HUD 0.30 (CPU 0.37, GPU 0.45) | bloom 0.9 (0.6), half resolution 0.6, HUD 0.4 (CPU 0.45) |
| circuit | nothing above 0.12 | bloom 1.7 GPU 1.25, half resolution 0.9, drop shadows 0.34 |
| yard | lights 0.48, shadows 0.36 | opaque meshes 3.9, shadows 3.8, half resolution 2.9, lights 2.2 |
| lot | shadows 4.5 (0.66), lights 2.4 (0.20), opaque meshes 1.0 (0.58) | shadows 31 (18), opaque meshes 25 (22), lights 13.6 (6.6), half resolution 9.1, blended meshes 1.9, TAA 1.0 |

- **The RTX 5080 has no GPU limit in any scene**; its largest costs are CPU (particles, text, the HUD) and the unexplained 3D time.
- **On the Radeon, 2D bloom is the largest 2D cost** (circuit 1.7, showcase 1.4) and fill matters everywhere; drop shadows cost circuit 0.34 ms, so the screen-sized targets in the backlog are small at 720p.
- **3D shadows and lights are the unexplained time**: theirs is the only frame cost well above their GPU time (backlog).

### Phase 13, the overlay (15 Dec 2026)

`core/ui/profilerOverlay.ts`, `core/profiler/hint.ts` (`frameHint`), `prof_overlay` and Shift+F3; the F3 readout's frame time is the median of the true lengths, and its expanded list has the worst of the last 120. Tested in `test/frameHint.test.ts` and `test/gpu/engine/profilerOverlay.test.ts`. Decisions a later phase meets:

- **The hint**: catching up when a frame runs more than one tick and the simulation is over half its CPU; waiting for the display when CPU and GPU are both under three quarters of the median frame; otherwise the larger of CPU and GPU, every clock added up. A 30 Hz display's two cheap ticks a frame are not catching up.
- **The panel reads the recorder four times a second**, since `snapshot()` copies the ring, and computes its breakdown then, not every draw. It costs about 0.7 ms of CPU a frame (showcase and lot, RTX 5080), in its own zone, mostly text that changes at each refresh.
- **It raises `prof` to 1 only if it was 0, and puts back only what it raised.**
- **The arrow keys are taken only while frozen**, so they never steal a player's input; a click on the graph freezes and picks, and a click on the picked frame records afresh (owner, 15 Dec 2026: there was no easy way out of a picked frame). A click on a section's head (CPU, a GPU clock, counts) folds it, so one area can be read alone (owner, same day); a section is named by its head without the numbers, so it stays folded as they change.
- **Gauges joined the report** (`Levels`), so `prof_print` shows them too.
- **The pane's key tool sends no code**, so the browser check opened it with a synthetic Shift+F3 on the canvas. Checked on the showcase (GPU-bound, uncapped), the lot (waiting for the display at 120 Hz) and the lot in a phone-sized view; a real click picked a frame and the arrow keys stepped. CPU-bound and catching up are forced in the GPU tests.
- Two probes failed the tests: the median shown as the worst, and the panel drawn outside its zone.

### Phase 14, traces and `profile_scene` (15 Dec 2026)

`core/profiler/trace.ts` (`profileTrace`), `prof_capture` and `prof_export`; the editor's `profilePlaying` on its automation hook, `SceneCamera.profile` and the MCP tool `profile_scene`. Tested in `test/profileTrace.test.ts`, the capture and export cases of `test/gpu/engine/profilerOverlay.test.ts`, and `packages/editor-host/test/server.test.ts`. Decisions a later phase meets:

- **Chrome's JSON trace format**, which Perfetto and DevTools both open: a track of frames, one of CPU zones, one per GPU clock, and counter tracks. GPU passes are placed in their frame from its start, since the GPU's clock is not the page's.
- **Perfetto names a counter track after the event and its argument's key**, so the key is the unit (`uploads bytes`).
- **A capture freezes after exactly the frames asked**; the last one still gets its length from the next frame, which the recorder accepts while frozen.
- **`profile_scene` runs in the GPU Chrome that `screenshot_scene` uses**, playing the scene as the editor holds it. The breakdown is computed in the page, which has the engine, and the trace file goes to the OS temp folder.
- **No DevTools zones of their own**: `performance.measure` on every zone would cost in the hot path, and DevTools opens the exported trace anyway.
- **Checked end to end**: a `Chase` slowed on purpose in the platformer's definition was the top class `profile_scene` returned, over MCP alone, with the hint `catching up: 6.0 ticks a frame`. Perfetto's trace processor (v59.1) loaded the saved trace: frames, nested zones (six `tick`s inside `simulation` in a frame), the WebGL track and counters, and every GPU pass inside its own frame. The planted slowness was five times the 2 ms planted, since the editor's page registers the game definition once per game it makes. Reverted after.

### Phase 15, shader switches (15 Dec 2026)

`core/renderers/shaderFeatures.ts` (`withoutFeatures`, `//#if` markers), `webgpu/variants.ts` (`PipelineVariants`); 2D: distortion, glitch, chromatic aberration, grade, scanlines, grain, vignette and flash in the composite, and bloom's glow there too; 3D: normal maps and reflections in the mesh shaders, fog in the resolve, film (vignette and grain) in the composite. Tested in `test/shaderFeatures.test.ts` and `test/gpu/engine/renderSwitches.test.ts`. Decisions a later phase meets:

- **A feature is marked in the source, not built by string templates**: `//#if name` ... `//#else` ... `//#endif`, comments, so the default shader is the source as written. A test holds each feature's own code to be gone without it and the rest to stay.
- **WebGL compiles a variant at once, the first frame it is needed; WebGPU in the background** (`createRenderPipelineAsync`), keeping the pipelines it had until then. `whenSwitched()` waits for it, which `prof_costs` already awaits, so the costs code did not change.
- **A variant is per set of features off**, cached by a sorted key, and only for the shader that has them: fog off compiles no mesh pipelines.
- **A WebGL variant fills the uniforms it lost with `null`**, so setting them does nothing.
- **What they cost: little.** Every scene on both GPUs, 4 rounds: no shader switch is above 0.35 ms anywhere. The largest is 3D film on the Radeon's yard (+0.34 ms GPU); on the RTX 5080 none is real beyond chromatic aberration's 0.30 ms of the showcase's frame. Bloom's passes and the resolution stay the large post costs, so milestone 7 has nothing to gain inside these shaders.
- **A 2D bug found by the tests**: after a composite, the scene's texture stayed on unit 0 while the next frame drew into the scene, and WebGL refused every solid batch until a sprite rebound the unit. Solid shapes drawn before a frame's first sprite vanished in any game with lighting or post effects. The effects pass now unbinds what it read (`#releaseUnits`); `test/gpu/webglFrames.test.ts` fails without it. Phase 11's "changes no pixel" test had compared black frames.
- **`npm run typecheck` had failed since phase 13** (the bench's fixtures and two engine tests); a check run through `| tail` hid it. Fixed here.

Related: [[3d]], [[upscaling]], [[working-style]], [[code-style]]

### Phase 16, render target switches (15 Dec 2026)

In `webgpuRenderer.ts`: `r_dbg_msaa`, `r_dbg_normal_depth` and `r_dbg_velocity`. Tested in `test/gpu/engine/renderSwitches.test.ts` (each off and on inside a validation error scope, the frame after matching the one before). Decisions a later phase meets:

- **The main pass has a shape** (samples, normal and depth, velocity). A change rebuilds the sky, mesh and particle pipelines, resizes every view's targets, drops the bundles (recorded as `targets changed`) and invalidates TAA's history. `whenSwitched()` reshapes at once.
- **A target that is off stays in the pipeline with `writeMask: 0`** and is neither resolved nor stored, so the shaders did not change. With one sample the pass draws straight into the post textures.
- **The post stages that read a missing target go off for the frame, not for the player**: AO and depth of field with normal and depth, and fog's shader feature; TAA and motion blur with velocity. `this.effects` keeps what the game set.
- **What each feature costs a frame** (on less off; not what the switches cost), 4 rounds, GPU then frame: on the Radeon's lot MSAA is 4.0 and 4.6 ms, velocity 1.8 and 2.0, normal and depth 0.8 and 1.1; on its yard each is under 0.8. On the RTX 5080 none is above 0.22 ms of GPU. MSAA joins the backlog.

Related: [[3d]], [[upscaling]]

### Phase 17, GPU memory (15 Dec 2026)

`core/renderers/gpuMemory.ts` (`GpuMemory`, `textureBytes`, `memoryReport`), `renderer.memory`, the `GPU memory: <kind>` gauges, `prof_memory`, and `memory` in `profile_scene`'s answer. Tested in `test/gpuMemory.test.ts` and `test/gpu/engine/gpuMemory.test.ts`, each probed. Decisions a later phase meets:

- **WebGPU allocations go through the ledger** (`memory.texture(device, kind, descriptor)`, `memory.buffer(...)`), which wraps the object's `destroy` to free its row. The kind is the caller's; a usage flag cannot tell a mip-generated image from a render target. WebGL's go through `device.ts` helpers (`createTexture`, the render target functions, `bufferStorage`, `deleteTexture`, `deleteBuffer`), keyed to the context by `recordMemory`.
- **A 3D renderer counts its HUD's WebGL context** with `include`, and the 2D context clears its own rows when it is lost.
- **Sizes are what an allocation asks for**: every level, layer and sample, compressed formats by block. An unknown format throws rather than guessing.
- **A destroyed WebGPU renderer destroys whatever it made that is still alive** (`destroyMade`). Its geometry and material caches were dropped without destroying their buffers, and the device is shared, so every game the editor destroyed left them behind. Fixed here.
- **A level left returns to the total it left from, visit after visit**; the unit primitive shapes every scene shares stay.
- **What scenes hold** (RTX 5080, bench size): yard 173 MB, lot 827 MB, showcase 25 MB, facility 18 MB. 3D render targets are 139 MB in both 3D scenes, 93 of them shadow maps. The lot's findings are in the backlog.

Related: [[3d]]

### Phase 18, the server (15 Dec 2026)

`m2d-server`: `MatchHost.capture({ ticks, level })`, the worker's `replicate` zone and `tick late` counter, `stats.recording`. Tested in `packages/server/test/profile.test.ts` with `fixtures/slowMatch.ts`, each probed. Decisions a later phase meets:

- **A tick is a frame**, begun and ended by the worker around it, so the simulation's own zones and class tables need nothing new. `tick late` is milliseconds after the tick's due time, counted rather than gauged so a frame keeps its own.
- **Recording is a capture only**: from empty at the level asked, frozen after the ticks, sent as the snapshot, then level 0. Off, the worker only opens and closes empty frames. `stats.recording` says which, so a test can see it is off.
- **One capture at a time**; asking during one returns it, and a match that ends refuses it rather than leaving it waiting.
- **The snapshot is the browser's**, so `profileReport`, `averageProfile` and `profileTrace` read it unchanged.
- **A client sees the server only when both ends want it** (owner, 15 Dec 2026): the server's `debug` option, off by default, records every tick at level 2 and offers it in `welcome`; a client asks with the `debug` envelope (`net.watchServer`), which the overlay sends while it is open. A server without `debug` ignores it, and its level stays 0. Tested in `profile.test.ts` and the overlay's tests, each probed; the `debug` checks in the worker are a second guard, since a recorder at 0 has nothing to send.
- **What is sent is small**: each tick's time, lateness and top-level zones for the graph, and `profileReport`'s lines for the ticks since the last message, twice a second; not the frames themselves. The overlay shows it as a Server section that folds like the others, with its own graph against the tick's length.
- **The keep's dev server turns it on with `M2D_SERVER_DEBUG=1`**; seen in a real browser with the keep online.

Related: [[networking]]

### Milestone 7, the Windows frame gap: empty draws (15 Dec 2026)

**Before** (baseline, `89a6d49`): the lot 12.3 ms a frame on the RTX 5080 with 2.2 ms CPU and 1.4 ms GPU; 71.2 ms on the Radeon with 47.3 ms GPU.

**The cause, narrowed:**

- **Depth decompression between passes: wrong.** GPU spans with their starts showed the passes back to back (1.4 ms of gaps on the Radeon, not 22).
- **Presentation: wrong.** The lot at 320x180 took the same 12.4 ms on the RTX.
- **Uploads: wrong.** 260 KB a frame.
- **Dawn validating indirect draws: no measurable change** with `--enable-dawn-features=skip_validation`.
- **Named by Chrome's trace** (CDP, categories `gpu`, `gpu.dawn`): Chrome's GPU main thread was busy 60% of the time, 5.7 ms a frame of it in `Queue::Submit`. Dawn's D3D12 backend replays a render bundle command by command, so every draw costs at every submit.
- **The draws:** the lot issued 7,366 a frame, every group (1,137) in every pass (8), each an indirect draw whatever the cull left in it. Reading the indirect arguments back showed 1,226 of 9,096 with any instance: 87% empty. The feature costs fit about 0.85 µs a draw: shadows off saved 4.5 ms for about 5,000 draws, the lights 2.65 ms for about 3,200.

**The fix:** a pass leaves out a group the cull will leave empty, judged by the cull's own tests (level of detail from the camera, the pass's frustum, casting for a shadow map), on the group's instances binned into 32 m cells under 128 m blocks. A batch's cells are kept until its version changes. Group-wide bounds alone took only 1,000 draws off, since a model's instances spread over the whole lot. The bundles record again when a pass's skipped set changes (the record reason is now `skipped groups changed`). Switch `r_dbg_draw_skipping`.

- **Checked against the GPU:** the readback showed 1,315 draws issued for 1,226 filled, and none filled was skipped, in the lot and the yard.
- **CPU:** the first version cost 3.8 ms (75,000 16 m cells, array destructuring in the loop); blocks, 32 m cells and a loop without allocation brought it to 1.1 ms.

**After:**

| | Lot frame | Lot CPU | Lot GPU |
| --- | --- | --- | --- |
| RTX 5080 | 12.3 → 9.1 ms | 2.2 → 3.3 ms | 1.4 → 1.4 ms |
| Radeon | 71.2 → 57.2 ms | 2.5 → 3.3 ms | 47.3 → 44.7 ms |

The yard did not move (146 draws). The lot on the Radeon is still under the 30 fps floor: its GPU time is the main pass and the cascades themselves (backlog).

**Tests:** `renderSwitches.test.ts` draws boxes at two levels of detail on either side of a boundary, one behind the camera and one across the frustum's edge, and asks for fewer draws and the same pixels with the switch on. Making the frustum test ignore the radius, the level of detail 20% too eager at either bound, or the casting flag inverted each fails it. The tests that count draws to see which passes are planned (cube faces cached, four cascades, a light's reach, a level of detail past the shadows) now turn the switch off, as they test the plan, not the skip.

### Milestone 7: depth tested early (15 Dec 2026)

**Before** (`c99b64e`): the lot on the Radeon 57.2 ms a frame, 44.7 ms GPU: the main pass 26.7 ms, the sun's cascades 13.5.

**The cause, narrowed:**

- **Triangles:** the lot draws 2.7M a frame in the view and 4.0M in its shadow maps. Per pass on the Radeon, the cascades cost about 2 ms each plus about 2.2 ms per million triangles (0.1M, 0.6M and 2.7M took 2.2, 3.4 and 7.9 ms). At that rate the main pass's 2.7M would be about 6 ms, so most of its 26.7 ms is per pixel.
- **The shader:** every opaque mesh and every caster was drawn with the one shader whose alpha test may `discard`, chosen by a material flag at run time. A shader that may discard has its depth tested after it runs, so every hidden surface was shaded in full, four samples deep. Compiling it without the `discard` (foliage drawn wrong, for the timing only) took the main pass to 21.0 ms and the cascades to 9.0.

**The fix:** the alpha test is a shader feature (`//#if alpha_test`). Opaque and blended meshes compile without it; a `mask` material draws with its own cut-out pipelines, which keep it. An opaque caster draws its shadow with no fragment stage at all, a cut-out caster with the alpha test.

**After:**

| | Lot frame | Lot GPU | Main | Cascades | Yard GPU |
| --- | --- | --- | --- | --- | --- |
| Radeon | 57.2 → 52.1 ms | 44.7 → 39.4 ms | 26.7 → 22.3 ms | 13.5 → 11.5 ms | 7.1 → 6.3 ms |
| RTX 5080 | 9.1 → 9.1 ms | 1.4 → 1.2 ms | | | 0.26 → 0.24 ms |

The cut-outs still pay what they paid before; the gain is everything else.

**Tests:** a GPU test captures the shader and pipeline descriptors and checks that only the cut-out pipelines' shaders contain a `discard` and that only cut-out shadow pipelines have a fragment stage. A new test casts a cut-out's shadow through its cut. The existing cut-out test now compares the floor through the cut with the floor beside it: before, a cut drawn black passed it, since it only asked that the colour be grey. Drawing a cut-out with the opaque pipeline, casting it with the depth-only one, or keeping the alpha test in every pipeline each fails one of them.

- **Committed with `test:node` failing**: `shaderFeatures.test.ts` lists every feature a shader marks, and `alpha_test` was missing from it. Found in the next session's review and added; its cases now hold the `discard` to be gone from the shader without the feature.

### Milestone 7: shadow detail by cascade (15 Dec 2026)

**Before** (`8056b8c`): the lot on the Radeon 50.4 ms a frame, sun shadows 11.0 ms of GPU.

**The cause:** a probe reading the indirect arguments per pass gave the triangles each pass drew: the view 2.71M, the four cascades 0.12M, 0.59M, 2.68M and 0.15M. The third cascade is wide, so it held most of what the camera sees, and drew it at the camera's level of detail. Trees were not the problem: the compiler already gives them five levels down to 1%.

**The fix:** a sun cascade draws a caster at no finer a level than the share of that cascade's half-width it covers (`r_dbg_shadow_detail`). The cull caps the coverage per pass, and draw skipping caps it the same way, so it never skips a coarse level a cascade now draws. The third cascade went from 2.68M to 1.77M triangles; most of what is left is at its coarsest level or in models with one level. `stats.casterTriangles` (the readout's `shadow tris`) counts what the shadow maps draw.

| | Lot frame | Lot GPU | Sun shadows |
| --- | --- | --- | --- |
| Radeon | 52.4 → 49.3 ms | 40.7 → 36.2 ms | 11.0 → 7.8 ms |
| RTX 5080 | 9.4 → 9.4 ms | 1.15 → 1.17 ms | |

The yard did not move on either. Screenshots of the lot with the switch on and off differ no more than two shots of the same frame.

**Test:** a ball with a fine and a coarse level, whose cascades must cast the coarse one with the same casters and the same view, and whose shadow must be the same with draw skipping on and off. Without the cull's cap it fails on the triangles; without draw skipping's it fails with a hole in the shadow. The first version compared statistics only, which count what the cull keeps, not the draws issued, and passed without draw skipping's cap: a ball inside the scene's box hid its own shadow.

### Milestone 7: multisampling and velocity as settings (15 Dec 2026)

There is no overall quality level, so the owner chose a setting of its own: `r_msaa`, saved, on by default, a row beside anti-aliasing in the settings menu (owner, 15 Dec 2026). The velocity target is drawn only while `r_taa` or `r_motionblur` is on. Both reshape the main pass as phase 16's switches do, and `game.renderSwitches` lists `r_msaa`, so `prof_costs` prices it.

What each saves, `--costs`, 4 rounds, ms of frame (GPU in brackets):

| | Lot, Radeon | Yard, Radeon | RTX 5080 |
| --- | --- | --- | --- |
| `r_msaa` off | 2.9 (2.4) | 0.8 (0.5) | under 0.25 |
| velocity, with TAA and motion blur off | 1.3 (1.1) | 0.9 (0.7) | under 0.1 |

MSAA is cheaper than phase 16's 4.6 ms: early depth took its share of the hidden surfaces. Defaults are unchanged, so the default frame is too; the gain is the player's, on a weak GPU. **Test:** the settings reshape the pass, MSAA's targets go and come back, and velocity goes only when neither reader is on; each half broken fails it.

### Milestone 7: levels cross-faded (15 Dec 2026, in progress)

Every camera view draws an instance within 10% of a level boundary's coverage at both levels, in a fading slot of its own after the passes' slots, with how far across the band it is in the remap entry's top byte. A screen-space dither keeps each pixel from exactly one level. Only fading draws take a shader that may discard (`//#if dither`; cut-outs and blended draws keep it too), so steady opaque draws keep early depth. Shadows switch at once. Draw skipping knows the steady and fading slots; a group of one level never fades, and a frame with no levels draws no fading list. Switch `r_dbg_level_fade`.

**What it costs:** the lot on the Radeon, 3.1 ms of frame (2.8 GPU), from the instances drawn twice in the band.

**Trees vanished until the next step** (owner, walking the lot): a view's fading slot comes after every shadow pass, so its index moves as point shadow cubes come and go. Its draw list was keyed by view and replayed at the old slot's offsets, drawing another pass's arguments; a probe walking 121 places found the cull and draw skipping in agreement, which ruled them out. Lists are keyed by slot again. The fade test now leaves the band and adds a lamp, then returns: the ball vanished before the fix. Under TAA the dither moves each frame (`post[7].w`), so the history averages it into a blend; without TAA it holds still. A scripted walk with screenshots shows a tree's crown changing gradually over several steps where its two levels differ most. **Tests:** a ball whose two levels are the same shape in two colours, on the boundary, shows both colours over the same area as one level; a one-sided dither, the finer side never fading, or draw skipping hiding the fading draws each fails it.

**A line, not a band** (owner, 15 Dec 2026): standing in the band kept both levels drawn for as long as one stood there; the owner wanted the boundary a line and the fade a moment in time. The cull now keeps, per camera view and instance, which side of its range it was on and since when (fadeState), and draws both levels for 0.4 s from the crossing; one that turns back resumes from where it had got to. The memory is by instance index, so it is cleared whenever the group starts, level ranges, views or the switch change, and a group of one level never fades: a test's next scene reused an index for a plain box, which faded in. A first-seen instance is settled as started in the far past: now - 0.4 rounded to a hair short of done in f32 and drew it in the fading list, now and then. Draw skipping cannot see the memory; it keeps a group's fading draws for the fade (plus 0.1 s) after any frame in which a cell, its distances widened by how far the camera moved, straddles a boundary, after a change of lens or lodDistance, and always for groups that are not batches, which move themselves. **Tests:** a moving ball halfway through, done, turned round at a quarter, and with a lamp's passes coming and going; a still batch with the camera walking over the line. Probed: no turning round, no fade, skipping blind to moving groups, to the camera's step, or keeping no fades each fail. **Cost** (Radeon lot): 0.9 ms of frame, 0.1 GPU (1.5 as a band); the lot 47.6 → 33.6 ms against 8056b8c in this run (that baseline was 53.1 in the last; the Radeon's runs vary by a few ms).

**Seeing it:** the owner saw no transition at the lot's distances, so `r_dbg_lod_distance` scales every switch distance (cull, draw skipping and the nearest-draw sort alike); at 0.2 the boundaries come within a walk. Tested: a ball on its fine level turns coarse at 0.5; leaving the scale out of the cull or of draw skipping fails it.

**Trees, the candidates:** the packs of `lolipop_1707` ("LOLIPOP") on Sketchfab, CC BY 4.0, ship levels and a billboard: oak, maple, birch, pine, fir, bushes. Poly Haven's glTF trees hold level 0 only. The owner liked the oak, pine and bush packs (15 Dec 2026).

**Trees, adopted** (15 Dec 2026): the lot's broadleaves are medium and small oaks, its conifers big and medium pines, its shrubs big and small bushes, two of each, 12 models (the owner: 22 were more than a random turn and scale need; each is its own draws and its own copy of the shared textures) (`PACK_MODELS` in `examples/scripts/compileModel.ts`), each spot scaled to the height it had. The compiler keeps a source's own levels (`levelsOf`, `AUTHORED_DISTANCES`: a tree at 20, 45 and its billboard at 100 m) and reads a cut-out from a colour map's own alpha. What it took:
- **A pack lays out its levels too.** Each tree's `_LOD1`, `_LOD2` and `_Billboard` stand 40 m apart along z (20 m for pines, 3 m for bushes), each on its own origin at the trunk: levels are placed by their own origin, not the tree's. The test lays its levels apart.
- **The alpha map lookup took the colour map for its own alpha map** whenever a texture was not named `*_diff_<n>k` (the replace left the name as it was, and that file exists): bark came out blended. It now looks only beside a Poly Haven name.
- **Measured** (Radeon, three repeats, against `8056b8c` with everything milestone 7 holds uncommitted): the lot 52.3 → 37.8 ms a frame, GPU 36.7 → 23.5. Shadow detail (−3) and the cross-fade (+3.1) roughly cancel, so the trees are most of it.
- **With 12 models** (same comparison): 53.1 → 35.4 ms a frame, GPU 39.7 → 23.1, CPU 4.2 → 3.4. `--costs` after: opaque meshes 14.0 ms, shadows 11.9, full resolution 7.1, point and spot lights 6.5, MSAA 2.3, blended meshes 2.0, velocity 1.9, the cross-fade 1.5 (3.1 with the old trees); draw skipping saves 12.2.
- **Downloading:** Sketchfab needs a signed-in account; the page's `/i/models/<id>/download` gives each format's archive, whose URL answers with a signed S3 link. Three requests in a row drew a 429; a minute apart was fine. Nothing can fetch them, so they are committed, trimmed (`trimPacks.ts`, `examples/sources/lolipop/`, 23.6 MB against 185 MB of zips; the owner chose this over Git LFS, whose free bandwidth CI's cold caches would use up). Colour maps are WebP at quality 80 (sharp's default; 30 to 37 dB on the visible pixels). Lossy WebP halves the colour resolution, which is where a normal map keeps its direction: normal maps came back at 23 dB at any quality, so they and metallic-roughness are near-lossless at level 50 (41 dB or better). CI's built-asset key hashes `examples/sources/`.

### Milestone 7: the main pass, by model (15 Dec 2026, in progress)

The lot's main pass on the Radeon was 12.6 ms of 21.6 GPU. With every prop hidden it is 3.4 ms, so the props cost 9, about 7 of it at a quarter of the pixels: it is vertices, not pixels. A per-model count of the view's triangles (the cull's indirect arguments by group) found the fence panel at 336K of 1.12M and one grass at 293K.

- **The chain-link fence.** Its posts (3,024 triangles) were blended: their alpha map is 99.97% solid and the compiler called a map opaque only when every pixel was. Blended, they counted as foliage, and wood never thinned past a cut-out in a kind with no card thinning, so they stayed whole at every distance. A map with nothing clear and at most 1% soft is now opaque, and only `tree` and `ground` hold wood back for their cards. The panel has four levels (3,054 to 119), the gate 25,174 to 761; the view 1.12M to 0.80M triangles; the main pass 12.6 to 10.7 ms. **Tests:** a solid map with a soft pixel stays opaque and one soft everywhere blends; a prop with a cut-out thins its solid parts. Each fails without its fix. Only the two fence pieces were affected.
- **A draw distance for ground cover** (owner, 15 Dec 2026: tried at 25 m, settled at 35 with `r_dbg_lod_distance 1.4`). The compiler's `drawDistance` writes `drawnTo`, the coverage below which a model draws nothing; the loader makes it the last level's lower bound, so the cull, the level fade (it dissolves out) and draw skipping honour it with no renderer change. Priced first by raising the batches' bounds in the page: at about 25 m it saved 2.6 ms GPU, all ground cover costs. **Tests:** the loader reads it with one level and several; a still batch dissolves out and then draws nothing, failing when the fade-out is broken. The owner finds the lot's grass sparse and oddly laid out anyway (a scene matter, not done).
- **A potted plant lost its pot a few metres off** (owner). The compiler keeps a mesh it could not thin as one mesh in both levels; the scene keyed prop batches by geometry and material only, so level 1's pot joined level 0's batch: drawn twice up close, never at level 1's distances. Draw skipping and the fade were ruled out by switching each off. Parts shared by neighbouring levels now go into one batch over both ranges. Four models had it: both potted plants, the portable generator, the power pole. **Test:** a part two levels share is drawn once at every coverage either covers; it fails without the fix.
- **Measured** (Radeon, two rounds, the probe's camera): GPU 21.6 → 18.3 ms, main pass 12.6 → 9.4, sun shadows 4.9 → 4.3.

### Milestone 7: frames paced (15 Dec 2026)

The owner, on the Radeon at the lowest settings and half resolution: the counter read 30 to 40 fps and its graph was flat, yet play felt like 15. Recording each drawn frame's start while walking: frames from 0 to 5 refreshes apart, a quarter of them under 8 ms after the one before, and 70 to 100 ms gaps several times a second. The GPU could not keep up, frames queued, and the browser let them out in bursts. The game moves by the time each frame really took, so nothing moved wrongly; only when frames reached the screen was uneven.

- **The graph hid it.** It plotted the frame rate averaged over each second. It now draws a bar per frame (the last 120, start to start, against 100 ms, lines at 60 and 30 fps). **Test:** a run of 33 ms frames with a 90 ms one and a 5 ms one shows both. The owner asked that pacing be judged on it.
- **The fix:** `r_framepacing`, saved, on by default. After a frame the loop asks for the next animation frame only once `queue.onSubmittedWorkDone` settles (`renderer.framesDone`). Polling instead, skipping animation frames while the GPU was busy, spun the page's callbacks every 3 ms: a browser with nothing to draw runs the next one at once. **Test:** a 3D game asks for no frame until its GPU work is done, and at once with pacing off; it fails when the loop does not wait.
- **Measured** (Radeon, lowest settings, half resolution at 1280x676@2, 6 s walking): off 36 fps, 85 of 216 frames exactly two refreshes, 61 under 8 ms after the last, the longest 86 ms; on 28 fps, 160 of 167 exactly two refreshes, none bunched, the longest 45 ms. Pacing trades the average for an even 30.

### Milestone 7: lamp shadows fade (15 Dec 2026)

The owner: lamp shadows were plain to see switching on and off, and came on only close by. The lot has 73 lamps (52 lanterns of 24 m reach); `medium` gave three cubes and `low` none. A lamp took a cube only at half again the weakest holder's light on the camera, and one that lost its cube dropped its shadow at once while its light went on through walls.
- **The fix.** A shadow's strength is a smoothstep from the strongest lamp left without a cube to twice it, so a lamp is faded out before its cube can change hands; every strength change eases over 0.25 s. Cubes: `low` 2, `medium` 6, `high` 8 (`MAX_POINT_SHADOWS` 8). A still lamp's cube is drawn once, so the count costs memory (1.5 MB a cube at `medium`), not time: point shadows 1.07 ms of GPU with six cubes at the benchmark's camera against 1.1 with three. **Test:** a camera walking past three lamps with two cubes; no lamp's strength changes by more than a quarter second's worth in a frame. Without the fade it fails: a lamp went from 1 to 0 in one frame.
- **Lot now** (Radeon, three repeats): 29.6 ms a frame, GPU 17.0.

### Milestone 7: server ticks on time (15 Dec 2026)

`m2d-server`'s `TickLoop` (`src/tickLoop.ts`), which the match worker runs its ticks on. Tested in `packages/server/test/tickLoop.test.ts` on a virtual clock, each case probed (no margin fails the grid and fine-timer cases, the largest overshoot as margin fails the fine timer's spin share, no catch-up limit fails the stall case).

- **The cause is the timer's resolution, not the tick.** A bare copy of the old loop, with no game, was 7.7 ms late. Node's timers and `Atomics.wait` wake on Windows' 15.6 ms grid; another process raising the system resolution to 1 ms (`timeBeginPeriod`) did not change it, since Windows 11 grants it per process, and Node 24 has no way to ask for it. The grid model, lateness uniform over the quantum, predicts every variant measured: sleeping to the due time 7.8 ms late (measured 6.5 to 8.4); sleeping to `q` ms before and spinning the rest late by (15.6 − q)²/31.2 and busy q²/31.2 ms a tick: q = 2 gives 5.9 (measured 5.0 to 5.9), q = 4 gives 4.3 (3.8 to 4.1, busy 3.6 to 4.4%), q = 8 gives 1.9 (1.8 to 2.0, busy 13 to 14%). Spinning the whole tick is 0 ms late at a whole core.
- **The loop wakes early by the overshoot four in five recent sleeps had, at most 4 ms, and yields (`setImmediate`) until the tick is due.** A fine timer's margin shrinks to its real overshoot, so Linux and macOS should begin ticks on time for well under a millisecond of spin; that is predicted by the model and the virtual-clock test, not measured, with no such machine here. The largest overshoot as the margin spun the full cap every tick wherever the timer was fine but now and then slow: 15 to 20% of a core in the real match. The 4 ms cap is the knee: 8 ms halves the lateness again for three times the spin.
- **Measured in a running match** (arena fixture, 300-tick captures): `tick late` mean 7.5 to 8.4 ms, p90 14 to 15, max 20 to 27, before; 4.0 to 4.7, p90 about 10, max 12, after. The worker's own tick CPU is 0.1 to 0.2 ms either way. The five-tick catch-up rule is unchanged and tested.
- **The pairs the keep showed are the same grid**: ticks due inside one quantum wake together. None ran back to back in the arena after the change.

### Milestone 7: destroying twice (15 Dec 2026)

A second `game.destroy()` threw in both Rapier backends: `rWorld.free()` on a freed world. `M2D.destroy` and each physics world's `destroy` now return at once the second time; `game.physics` is public, so the world guards itself rather than trusting the game to. Tested in `test/headless.test.ts` and `test/headless3d.test.ts` (2D and 3D, the game and the world) and `test/gpu/engine/resizeLifecycle.test.ts` (a drawing game releases its renderer once), each probed: without the world's guard the headless cases throw, and without the game's the renderer is released twice.

### Milestone 7: the overlay's GPU span (15 Dec 2026)

It does not hold; nothing in the panel needed fixing. The keep (built from this branch with the bench's build, page and GPU Chrome, 1280x720, 120 frames a reading, two rounds) with the overlay closed, then open:

| GPU | `UI` | `overlays` | total | panel's CPU zone |
| --- | --- | --- | --- | --- |
| RTX 5080 | 0.25–0.29 → 0.77–0.93 | 0.00 → 0.28–0.32 | 2.3–2.5 → 3.1–3.2 | 0.85–0.88 |
| Radeon (integrated) | 0.09 → 0.09 | 0.00 → 0.10–0.11 | 3.2–3.3 → 3.2 | 0.96–0.97 |

- **The 15.8 ms was the hidden pane.** The same build in the app's browser pane, hidden, ran at 27 fps and read 18 to 20 ms in `overlays` with the panel open. With it closed, the same 20 ms moved to `UI` and `overlays` read 1 ms. So the time follows whichever span draws last, and it is the browser holding a throttled frame. The pane could not be brought in front from the session to compare. The reference page now says to read GPU times from a page in front, and the backlog has an entry for marking throttled readings.

### Milestone 7: surface textures as KTX2 (15 Dec 2026)

The lot's surface maps as KTX2. Measured with `profile_scene`'s memory (RTX 5080, editor's GPU Chrome) on a copy of the lot without the 80 Poly Haven models, which this worktree had not built; texture bytes do not depend on them, so the drop carries over to the full lot.

| | Textures | Largest texture |
| --- | --- | --- |
| Before | 382.8 MB | `image 2048x2048`, 22.4 MB, then 60 `image 1024x1024` at 5.6 MB |
| Surface maps as KTX2 | 131.2 MB | the same 2048 image; the maps are `image (bc7) 1024x1024`, 1.4 MB |
| Truck and fox as KTX2 | 110.2 MB | `image (bc7) 2048x2048`, 5.6 MB |

- **The cause, with numbers that predicted the result.** A JPEG decodes to RGBA8 and is mipped on the GPU: 1024² × 4 × 4/3 = 5,592,404 bytes. BC7 with the file's own mips is 87,383 blocks of 16 bytes, 1,398,128. Sixty maps save 251,656,560 bytes, and the measured drop was exactly that, as was the truck's and fox's 20,971,464. The full lot should go from 470 to about 197 MB.
- **The untraced 2048 image was `models/CesiumMilkTruck.glb`**, a Khronos sample whose 2048 JPEG the compiler never saw; the Fox beside it carried a 1024 PNG. Both are re-encoded in place with `ktx2Parallel` (structure checked node for node, the fox seen walking), and the notice says so.
- **Engine:** a `mesh.texture` map named `.ktx2` loads through `modelLoader`'s `loadTexture`, transcoded in the model loader's workers as models are: on the main thread the lot's 60 maps were about a second of wasm at load (normal and `arm` maps 0.45 s each set, colour 0.13 s). sRGB or linear stays the slot's choice, as for a model. A 2D level never reaches it: the loader already refuses a `mesh` there.
- **Pipeline:** `encodeImages` in `ktx2Pool.ts` encodes loose images on the compiler's worker pool, with the settings of the glTF slot each fills. `buildModels.ts` fetches the maps into `assets-src/polyhaven-textures/` and writes `.ktx2` beside the dev textures; 60 maps encode in 26 s on 4 threads. The encode is faithful: each map's mean is within a level of the JPEG's and the region means of before-and-after shots differ by less than their noise floor.
- **Fixed on the way: a scene's shape materials never let go.** `Scene.unload` released its models but kept `meshMaterials`, and the next visit decoded and uploaded every surface map again, with a uniform per material: the lot left its surfaces on the GPU at each visit, 335 MB as JPEGs. The scene now gives them to `renderer.unloadMaterials` at unload; `gpuMemory.test.ts` visits a textured level three times and returns to the total it left.

Related: [[3d]]

