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
| `yard` | The yard: 3D with primitives and two models |
| `lot` | The yard's lot: 3D with thousands of props |

The scenes are listed in `packages/bench/src/scenes.ts`.

| Option | Meaning |
| --- | --- |
| `--repeats <n>` | Visits to each scene, each in a fresh page. Default 5 |
| `--frames <n>` | Frames measured in each visit, once with the recorder off and once with it on. Default 60 |
| `--out <file>` | Where the result goes. Default `.bench/results/`, which git ignores |
| `--software` | Measure a GPU that draws on the CPU, which is refused otherwise |
| `--delay <ms>` | Make every frame longer, to check that the benchmark notices |

It measures the working folder as it is, changes included, built as the examples are published. It uses the models already built and stops with the names of any that are missing. `npm run build-assets` builds them.

`M2D_CHROME` names another Chrome to use. Leave the machine alone while it runs.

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

`frame` is the number to trust for GPU work in 2D. The WebGL2 timer can report much less time than the GPU takes.

## How a visit goes

1. The page opens with its own animation frames and random numbers replaced. Each frame is 1/60 s to the game, however long it takes, so every visit runs the same ticks.
2. It enters the scene and plays 120 frames, waiting for files to load between them.
3. It measures with the recorder off, from around the page's frame callback.
4. It turns the recorder on and measures again.

The page is served isolated from other origins, which gives it a clock that steps 0.005 ms instead of 0.1 ms. The benchmark reaches the game through a line added to the engine's source as it is built, so an example needs nothing for it.
