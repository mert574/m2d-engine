# M2D Engine - Agent Context

M2D is a browser game engine: Rapier physics behind an engine-owned
interface, JSON scenes validated on load, and one input API over Pointer
Events and the keyboard. The repository is an npm workspaces monorepo.

A game is 2D or 3D, chosen per scene by `world.dimensions` and checked
against the game. The two are separate worlds that never share a body, a
camera or a renderer:

| | 2D | 3D |
| --- | --- | --- |
| Physics | Rapier 2D | Rapier 3D |
| Renderer | Batched WebGL2 | Retained WebGPU |
| Units | Pixels, y down | Metres, y up |

| Workspace | Contents |
| --- | --- |
| `packages/engine` | The engine, published to npm as `m2d-engine`: compiled `dist/` behind named entries (`m2d-engine`, `/schema`, `/physics`, `/actors`, `/constraints`, `/ui`, `/renderers`, `/net`, `/nav`, `/quality`, `/testing`). TypeScript source in `src/`, tests in `test/` |
| `packages/server` | The authoritative multiplayer host, published as `m2d-server`. TypeScript, published as compiled JavaScript with declarations |
| `packages/kit` | `m2d-kit`: the stock cast, scenery (sky, particles, ambient sound), prefab templates and helpers — too opinionated for the engine, too reusable for one game. TypeScript, published as compiled JavaScript with declarations; no DOM at load |
| `packages/editor-core` | The editor's headless core (document, writer, commands, validation). TypeScript, no DOM |
| `packages/editor-host` | The editor's host: serves one game's project to the editor, holds the open documents and their history, and is the MCP server agents edit through |
| `packages/bench` | `npm run bench`: plays fixed example scenes in a Chrome with the GPU and measures their frames |
| `packages/editor` | The editor app: DOM panels around engine viewports |
| `examples` | The demo games and the demo site |
| `docs` | The VitePress documentation site |

## Documentation is in `docs/`

All documentation lives in the VitePress site. Do not add documentation to
this file, the README or source-adjacent README files — a README that only
points at docs pages (`packages/engine/test/README.md`, the npm package
README) is the exception. When a change alters behaviour, update the page
that covers it in the same change, following
`docs/contributing/writing-docs.md`.

| Topic | Page |
| --- | --- |
| Setup, commands, minimal game | `docs/guide/getting-started.md` |
| Complete walkthrough | `docs/guide/first-game.md` |
| Scene JSON, hooks, switching | `docs/guide/scenes.md`, `docs/reference/scene-format.md` |
| Entities, actors, constraints, projectiles, collision categories | `docs/guide/entities.md`, `docs/reference/actors.md`, `docs/reference/constraints.md` |
| Quest, abilities, footsteps, NPCs, dialogue, minimap | `docs/reference/gameplay.md` |
| Physics: body types, units, stepping, queries | `docs/guide/physics.md`, `docs/reference/physics.md` |
| Input: keyboard, pointer, gestures, bands, pointer lock | `docs/guide/input.md`, `docs/reference/input-events.md` |
| Touch and on-screen controls | `docs/guide/touch.md` |
| Camera | `docs/guide/camera.md` |
| Perspectives: draw order, footprints, elevation, tile layers | `docs/guide/perspectives.md` |
| View, render resolution, UI resolution, world overlay, settings menu | `docs/guide/display.md` |
| UI components | `docs/guide/ui.md`, `docs/reference/ui.md` |
| Developer console, cvars, commands | `docs/reference/console.md` |
| The profiler: recording frames, zones, counters, snapshots | `docs/reference/profiler.md` |
| Sprites, sound, game loop, building | `docs/guide/sprites.md`, `docs/guide/sound.md`, `docs/guide/game-loop.md`, `docs/guide/building.md` |
| Clocks, the simulation tick, pause, time scale, timers | `docs/guide/time.md` |
| Headless games, splitting simulation from presentation, the server input gate | `docs/guide/headless.md` |
| Multiplayer: match modules, the server, tickets, the client, replication | `docs/guide/multiplayer.md` |
| The editor: projects, templates, assets, play, build, MCP tools | `docs/guide/editor.md` |
| Engine options and instance API | `docs/reference/engine-options.md` |
| Renderer contract, writing a backend | `docs/reference/renderer.md`, `docs/contributing/renderer-backend.md` |
| The kit: the stock cast and prefab templates, genre controllers, scenery (sky, scatter, particle fields, ambient sound), effects, random, textures, the audio option | `docs/reference/kit.md` |
| Example games and music credits | `docs/examples/index.md`, `docs/examples/music-credits.md` |
| Architecture and the rules each module keeps | `docs/contributing/architecture.md` |
| The determinism contract: what simulation code may read | `docs/contributing/determinism.md` |
| Tests, conformance harness, Chromium setup | `docs/contributing/testing.md` |
| The benchmark: measuring frames, reading a result | `docs/contributing/benchmark.md` |
| TypeScript: the shared config, the package entries, the source condition, no `any` | `docs/contributing/typescript.md` |
| Adding a demo, deployment | `docs/contributing/adding-a-demo.md`, `docs/contributing/deployment.md` |
| Common issues | `docs/contributing/troubleshooting.md` |
| Roadmap (big picture only) | `docs/contributing/roadmap.md` |

## Knowledge base

`knowledge-base/` holds decisions, learnings and working preferences (`notes/`, one file per topic) and the plans and records of big projects (`projects/<name>/`). It is an Obsidian-style graph linked with `[[note-name]]`. It is not documentation and not a work log. `knowledge-base/README.md` has the map, the rules and the templates.

- Before a task, scan this index and read the files that look related; follow their links for the rest.
- Keep it current both ways. Record what you had to learn because it wasn't here. When a decision changes, update its entry in the same change as the code. Skip trivia.
- Choose the scope from context: session-only (not recorded), project (that project's file) or repository (a topic note). After recording, tell the owner what you wrote and at which scope.
- At the end of every big session (for example, finishing a project's phases), extract the session's learnings.
- Adding, renaming or removing a file updates its links and this index in the same change. No file is left unlinked.

| File | Summary |
| --- | --- |
| `README.md` | The map of every note and project; rules for writing (brief and complete, no redundancy, no orphans); keeping it current and choosing the scope (session, project, repository); templates. |
| `notes/idiomatic-m2d.md` | How games are written on m2d: behaviour in actors, constraints and intents; everything else in scene data. Covers tunables (actor properties vs constraint params), what is not idiomatic (generated levels, custom ticks, hooks that set look or UI), and the showcase and docs demo exceptions. |
| `notes/code-style.md` | Readable code with few comments; lifecycle overrides call super; a name is checked where it is read; state says what clears it; a forgotten write is awaited at close; tooling that runs on Windows, macOS and Linux alike; a network fetch is tried again; an engine log is a refusal; an entity leaves through `game.removeEntity` and lets go in `destroy()`; fixes come with a repro. |
| `notes/demo-standards.md` | The quality and art bar for examples: native AAA, every demo a showcase, bright new demos, distinct menus per game, free open assets and how to word them. |
| `notes/working-style.md` | Parallel agents (a new port and temp dir after every owner message; never touch another agent's work), native Chrome when under WSL, before-and-after screenshots through the editor against a noise floor, waiting for background work before a turn ends, no symlinks in a worktree, a share of the machine, never all of it, browser tabs closed once checked, a check read by its exit code, one model build at a time (a `vite.config.ts` edit restarts every dev server), the session summary at completion, reporting only what was wrong before the work began, MCP parity for editor features, one commit per phase and the whole plan recalled after it, plain names over plan codes, and where roadmap, projects, docs and notes each live; reviewing with probes, invariants written before a concept ships, only the relevant tests after a fix, a test judged by what it would catch, a recorder that records the whole contract, stand-ins checked against what they stand for, and review briefs that steer. |
| `projects/editor/editor.md` | The editor project: its decisions, the backlog, and links to the shipped phase plans beside it. |
| `projects/editor/idiomatic-examples.md` | Shipped Nov 2026: every example and docs demo moved onto idiomatic m2d in phases 0 to 6; its decisions (the allow-list, what stays a hook, choices as player state, menus as UI scenes) and the record of each phase. |
| `projects/networking/networking.md` | Server-authoritative networking: the decision, the 3D online gaps, WebTransport datagrams, and what shipped. |
| `projects/engine-surface/engine-surface.md` | The test for what is first-class in the engine; the `m2d-kit` package for everything reusable but opinionated; the demotions to kit actors, constraints and prefabs; phases laid as dependency layers. |
| `projects/3d/3d.md` | 3D places and the asset library: backlog and record, with the renderer's plan `3d-and-editor` beside it. |
| `projects/canvas-removal/canvas-removal.md` | Shipped Nov 2026: the Canvas 2D backend and the renderer capability flags removed, every contract feature mandatory, a page without WebGL2 told so, and the GPU tests run in Node on Dawn and ANGLE with the browser tier on demand; the decisions and what each phase learned. |
| `projects/types/types.md` | Shipped Dec 2026: the whole monorepo in strict TypeScript with no `any`. The conversion's decisions, the phase order, how the subagents worked, and what each phase learned. |
| `projects/pathfinding/pathfinding.md` | One navigation API over a baked navmesh in 2D and 3D: the choice of recast-navigation-js, the phases and their record. |
| `projects/npc-ai/npc-ai.md` | The behaviour ladder (patrol, alert, telegraph, attack, recover), sight and hearing, and the games that adopted it. |
| `projects/scripting/scripting.md` | Planned: attaching a script to an object or event from the editor. |
| `projects/profiler/profiler.md` | Under way, milestones 1 to 6 of 7 done and milestone 7's fixes in progress: a frame profiler for 2D and 3D, and the fixes it finds, with a benchmark that compares commits, switches that price each rendering feature and GPU time per pass; its decisions, invariants and seven milestones. |
| `projects/upscaling/upscaling.md` | Planned: rendering below the output size and upscaling temporally. |
| `projects/light-baking/light-baking.md` | Planned: lightmaps baked once by a path tracer for a 3D scene's static surfaces, with probes for props and moving things; what engines do today, what the lot's day cycle and instanced props cost it, and the ready-made parts (glTF Transform's `unwrap`, Cycles headless). |
| `projects/asset-caching/asset-caching.md` | Planned: content-hashed asset URLs and a service worker that serves them from cache. |
| `projects/asset-import/asset-import.md` | Planned: bringing 3D models and 2D art into a project; which importer for each format. |

## Commands

```bash
npm install
npm run dev            # examples on port 3000
npm run dev:lan        # HTTPS on 0.0.0.0, for a browser on another machine (PORT=... picks the port)
npm run docs:dev       # documentation site
npm run editor examples/src/yard      # the editor on one game's folder (random port, printed; MCP at /mcp)
npm run editor new my-game --template 3d   # a new project from a template (2d or 3d)
npm run editor:mcp examples/src/yard  # the MCP endpoint over stdio, when no editor is running
npm test               # typecheck, lint, then node + gpu engine suites and every workspace's tests
npm run typecheck      # every workspace that has a tsconfig
npm run lint           # no `any`, no comment that silences the compiler
npm run test:node      # fast engine suite, no GPU
npm run test:gpu       # WebGL2 and WebGPU renderers in Node, on the GPU or Mesa's CPU drivers
npm run test:browser   # browser tier in headless Chromium: input, edit mode, context loss; on demand
npm run bench          # frame times of fixed scenes on the GPU
npm run build          # site/ = docs + demos
npx playwright install chromium   # once, for test:browser
```

## Rules for changes

- Nothing outside `packages/engine/src/core/physics/` imports a physics
  library. Game and engine code use `game.physics` and its body handles.
- Nothing outside `packages/engine/src/core/renderers/` touches a canvas
  context. Drawing goes through the renderer contract. A backend workaround
  lives in the backend.
- Nothing outside `packages/engine/src/core/input/` registers a DOM input
  listener, except the sound manager's one-shot autoplay unlock.
- Units are seconds and radians, with pixels in 2D and metres in 3D.
- Simulation state changes only in `fixedUpdate(dt)` (entities, constraints),
  `onFixedUpdate(dt)` (scenes), `game.time` timers and collision handlers.
  The per-frame `update(deltaTime)` is presentation only. Simulation code
  reads input from `this.input` on an entity (`game.input.snapshot` in a
  scene hook) and random numbers from `game.rng`.
  Nothing in game code reads `performance.now()`, calls `setTimeout` or uses
  `Math.random()` for anything the simulation sees.
- `test/determinism.test.ts` must keep passing: the same scene at 30, 60 and
  144 fps ends in bit-identical state. The full contract — including why
  simulation code never reads the camera — is
  `docs/contributing/determinism.md`.
- Simulation code runs headless: actors, constraints and the `onEnter`,
  `onFixedUpdate` and `onExit` hooks never read the camera, the renderer,
  UI or the DOM, constructors included. Presentation setup goes in
  `onShow` and `onHide`. A headless game throws on such a read
  (`docs/guide/headless.md`).
- Entities that appear during play are made with `game.spawn`, with plain
  data `options`, so a server can send them. State a client draws is
  declared in `static replicated`; events for a player's screen go
  through `player.notify`.
- Draw with `renderPosition` and `renderAngle`. Use `position` for logic.
- Annotations about an entity go through `game.worldOverlay`.
- The scene format is data: `sceneSchema.ts` describes it with the
  descriptors in `schema.ts`, and `sceneLoader.ts` only resolves
  cross-references and raises errors. A new scene JSON field goes into
  `sceneSchema.ts` and into `docs/reference/scene-format.md` — never into
  validation code written by hand, which tooling cannot read.
- A scene format change that existing files would fail bumps
  `SCENE_VERSION` and rewrites the repo's scenes at it (a test asserts
  every shipped scene is at the current version). There is no migration
  path, and adding one is editor work, not engine work.
- A constraint declares its tunables in `static params` as schema
  descriptors named after the fields they set, with defaults recorded as
  `initial` (never a schema `default`, which an override would apply).
  Callbacks stay out of `params`: they are code, not scene data. Override
  `configure` when a param is derived or merges.
- An actor declares what a scene may set in `static properties`, on the
  same terms. A subclass's declarations merge over its bases', so it
  restates nothing; an actor that declares none takes any bag, unchecked.
  A new actor that reads `options` declares them.
- An asset shared between scenes belongs in an asset manifest, keyed by a
  uid that a rename cannot break (`core/assets.ts`). A scene's `uses`
  block binds uids to local names and the loader expands it into the
  inline shape, so nothing downstream knows which way an asset arrived.
- Every scene object and UI element has a unique `id`. Code that builds a
  scene at runtime numbers its own objects; the loader never invents one,
  because an invented id is not stable across a reorder or a save.
- Scene and manifest JSON on disk is the canonical writer's output, byte
  for byte (`m2d-editor-core`'s `writeScene`/`writeManifest`; a test
  enforces it). After editing one by hand, run
  `node scripts/formatScenes.ts` in `examples/`. The layout scripts
  (`build*Scene.ts`) are seeds: they write a scene only when it is
  missing, and from then on the JSON is the scene, edited by hand or in
  the editor. `--force` rebuilds one from its script and discards those
  edits. A scene with a `generator` field is owned by that script, and
  the editor refuses to edit it until the field is deleted.
- An editor project is one game's folder with an `m2d.project.json`
  (`name`, `definition`, optionally `hooks`, `scenes`, `basePath`,
  `initialScene`, `display`, `input.actions`, `choices`, `settings` and `music`;
  `core/projectSchema.ts` is its schema). Its
  definition module exports `register(game)` (actors, constraints,
  intents, asset manifest) and optionally `GAME`; it never draws, so a
  headless game can import it. The optional hooks module exports
  `sceneHooks(game)` with each scene's presentation hooks, and may export
  `OPTIONS` (M2D options for the look, such as `textureFilter`). Every
  demo with scene files has one. `main.ts` boots the project with
  `bootProject` (`core/project.ts`), and the editor's checks and play mode
  use the same modules. See `docs/guide/editor.md`.
- The asset pipeline (Poly Haven fetch, model compiler) lives in
  `packages/editor-host/src/pipeline/`. The examples' `fetchPolyHaven.ts`
  and `compileModel.ts` wrap it with the lot's lists and paths.
- A new renderer feature is mandatory for every backend, with its
  conformance tests and a switch that turns it off
  (`docs/contributing/renderer-backend.md`) in the same change. Every
  backend must pass `npm test`, which draws through them in Node.
- Anything attached to `window` or `document` keeps a stable handler
  reference so `destroy()` can remove it.
- Tooling runs on Windows, macOS and Linux: npm scripts call Node scripts,
  never shell commands (`knowledge-base/notes/code-style.md`).
- Keys are physical codes (`'KeyW'`, `'Space'`), never characters.
- Other agents work on this repository concurrently. Ports, temp dirs and
  what you may touch are in `knowledge-base/notes/working-style.md`.
- Build what another game could also want (a constraint, an actor, a UI
  component) at the engine level; only game-specific parts stay in the
  demo. The demos are engine demonstrations.
- Never generate sprites or textures in scripts (the renderer showcase's
  stress-test generator is the one exception). Demos use free, open assets
  (OpenGameArt, ambientCG, Kenney; CC0 or CC BY), credited in
  `THIRD_PARTY_NOTICES.md` with pack, author, license and source URL only —
  no per-file checksums, and no counts of assets or demos anywhere, since
  numbers go stale. See `docs/contributing/adding-a-demo.md`.
- Make the code readable instead of commenting it. When code seems to need a
  comment, refactor first: rename, extract, split. A comment is the last
  resort, for what code can't say, and it is short. This holds for new and
  existing code. The codebase is over-commented, and reducing that is a
  standing side goal: wherever you make a change, delete the redundant
  comments around it and shorten the verbose ones
  (`knowledge-base/notes/code-style.md`).
- Games, examples and docs demos are idiomatic m2d
  (`knowledge-base/notes/idiomatic-m2d.md`).
