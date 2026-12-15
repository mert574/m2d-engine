# Benchmark

`npm run bench` plays example scenes in a Chrome with the GPU and measures their frames.

```bash
npm run bench                          # every scene
npm run bench -- yard lot              # some of them
npm run bench -- facility --repeats 9
```

| Scene | What it is |
| --- | --- |
| `showcase` | The renderer showcase, the 2D stress test |
| `facility` | The Facility's level: 2D with lights and post effects |
| `circuit` | Night Circuit's first race: 2D with lights, bloom and a HUD of shadowed text |
| `yard` | The yard: 3D with primitives and two models |
| `lot` | The yard's lot: 3D with thousands of props |

The scenes are listed in `packages/bench/src/scenes.ts`.

| Option | Meaning |
| --- | --- |
| `--compare <commit>` | Measure this commit and the working folder in turn, and compare them |
| `--to <commit>` | Compare with this commit instead of the working folder |
| `--copy-assets` | Copy the built models and sprites into the commits' checkouts |
| `--diff <before.json> <after.json>` | Compare two saved results, measuring nothing |
| `--repeats <n>` | Visits to each scene, each in a fresh page. Default 5 |
| `--frames <n>` | Frames measured in each visit, once with the recorder off and once with it on. Default 60 |
| `--out <file>` | Where the result goes. Default `.bench/results/`, which git ignores |
| `--view <w>x<h>@<scale>` | The page's size and device pixel ratio. Default `1280x720@1`. A full window on a Retina MacBook is `1512x860@2` |
| `--software` | Measure a GPU that draws on the CPU, which is refused otherwise |
| `--delay <ms>` | Make every frame longer, to check that the benchmark notices |
| `--costs` | Measure what each rendering feature costs each scene, as [`prof_costs`](../reference/profiler#feature-costs) does, with the benchmark's frames. One visit a scene |
| `--rounds <n>` | Rounds for `--costs`. Default 4 |

It measures the working folder as it is, changes included, built as the examples are published. It uses the models already built and stops with the names of any that are missing. `npm run build-assets` builds them.

`M2D_CHROME` names another Chrome to use, and `M2D_CHROME_FLAGS` adds switches to it, separated by spaces. Leave the machine alone while it runs.

On a machine with two GPUs, `--use-adapter-luid` picks one for the benchmark alone. `chrome://gpu` lists each GPU's `LUID={high,low}`, which the switch takes as `high,low`. The ids can change when the machine restarts.

```bash
M2D_CHROME_FLAGS="--use-adapter-luid=0,11100044" npm run bench
```

## Feature costs

```bash
npm run bench -- lot --costs
```

prints a table for each scene, largest cost first, and saves it beside the other results. Its `frame` column is the benchmark's frame, which counts the CPU and the GPU one after the other. It measures the working folder and takes no `--compare`.

## Comparing commits

```bash
npm run bench -- facility --compare master --copy-assets    # master and the working folder
npm run bench -- yard --compare 80c53df --to HEAD --repeats 3
```

Each commit is checked out under `.bench/checkouts/` with its own dependencies and kept for the next comparison. The two sides take turns, so a machine that warms up slows both.

A difference is marked `*` when it is larger than the noise: larger than both spreads, with no repeat of one side among the other's. That takes at least three repeats. Results from another machine, browser or frame count are refused.

A commit has no built models of its own. `--copy-assets` gives it the ones in the working folder that it lacks. They may not be the ones it was written for, which is yours to judge.

A commit older than the profiler has only the two `recorder off` lines.

Compare one or two scenes with `--repeats 3 --frames 30` while working. That takes a minute or two.

## What the numbers are

| Line | Meaning |
| --- | --- |
| `frame (recorder off)` | From the start of the frame until the GPU has finished it |
| `CPU (recorder off)` | The page's work on the main thread |
| `CPU (recorded)`, `zone: …` | The same work as the [profiler](../reference/profiler) sees it, and its outermost zones |
| `GPU (…)` | What the GPU timers report, by clock |
| `CPU in no zone` | The part of the recorded CPU time that no zone names |

Each number is the median of the repeats. The number after `±` is how far the repeats spread. Two runs of the same code differ by about that much, so a smaller difference means nothing.

`frame` is not the time between two frames on a screen. A game prepares the next frame while the GPU draws the last, and the benchmark does not: each frame starts when the one before it is finished. A page that outruns its GPU is blocked by the browser at random moments, and its CPU times then mean nothing.

`frame` is the number to trust for GPU work in 2D. The WebGL2 timer can miss time the driver spends between draws, so a `frame` far above it is worth looking into.

The default view has a fifth of a Retina window's pixels. Use `--view` for anything the GPU does per pixel, such as post effects.

## How a visit goes

1. The page opens with its own animation frames and random numbers replaced. Each frame is 1/60 s to the game, however long it takes, so every visit runs the same ticks.
2. It enters the scene and plays 120 frames, waiting for files to load between them.
3. It measures with the recorder off, from around the page's frame callback.
4. It turns the recorder on and measures again.

The page is served isolated from other origins, which gives it a clock that steps 0.005 ms instead of 0.1 ms. The benchmark reaches the game through a line added to the engine's source as it is built, so an example needs nothing for it.
