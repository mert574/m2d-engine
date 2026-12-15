# Adding a demo

Each example lives in `examples/src/<name>/` and is an editor project, written the way m2d means games to be written. The rules are in `knowledge-base/notes/idiomatic-m2d.md`; in short:

- Code is actors, constraints, net intents and a `game.ts` whose `register(game)` registers them.
- Everything else is scene data the editor and MCP can read and change: placement, the camera, the light and post, sounds, music and ambience, the HUD, menus as UI scenes, and what happens when as `world.rules`.
- `main.ts` is the generic boot, `bootProject`, and nothing else.
- A hook keeps only what has no data form, and says why. No hook sets the camera, the light, audio or UI, reads keys, draws a background or finds entities with `instanceof`.
- Painting of the game's own (a valley's ridges, a street's skyline) is a scenery actor placed in the scene, which the editor shows; weather, a plain sky and ambient sound are the kit's scenery actors (`ParticleField`, `Sky`, `Scatter`, `AmbientSound`). Simulation hooks go in the definition's `sceneHooks`, so a server and the editor's play run them.
- A level says where play starts with a `SpawnPoint`, never a start position in code; a game that builds its own avatar (a race's car) puts it at one.
- An actor nobody sees (a trigger, an invisible wall, a director) declares `static tool = { color, label }`, so the editor shows it.
- No file beside the scenes holds layout (`layout.json`), and no level is generated at run time.

`examples/test/idiom.test.ts` checks each example against these rules and runs `audit_project` on it. A departure fails the test unless it is on the test's allow-list, which only shrinks.

| File | Purpose |
| --- | --- |
| `index.html` | The page. Give the canvas a CSS size and load `main.ts` as a module |
| `main.ts` | `bootProject` with the project file, the definition, the hooks and the scenes folder. See [The project file](../guide/editor#the-project-file) |
| `m2d.project.json` | The project: definition and hooks modules, the opening scene, display, named input actions |
| `game.ts` | `register(game)`: actors, constraints, intents and the asset manifest; optionally `GAME`, the options the simulation needs |
| `hooks.ts` | `sceneHooks(game)`, only for what has no data form. Optional |
| `scenes/*.json` | Every level and menu |
| `textures/`, `sounds/` | Free, open art and audio, committed with their origin recorded in `THIRD_PARTY_NOTICES.md`. See [Assets](#assets) |
| `assets/` | Generated sprites. Only the renderer showcase has any; new demos should not |
| `m2d-kit` | What the examples share — the combat effects, the seeded random, texture tiling, the settings menu's Audio row — is [the kit](../reference/kit), imported by entry, never copied between demos. A demo's main menu is a UI scene in its own project, composed its own way over a backdrop layer it registers |

`.gitignore` excludes raster images, `.otf`, `.mp3` and `.wav` files. A demo that commits one of those needs a `!path` line there, as the two music tracks have.


The `basePath` engine option must point at the example's folder for sprite URLs in scene JSON to resolve. Pass it to `bootProject` derived from Vite instead of hardcoding each environment: `import.meta.env.BASE_URL + '<name>/'` is `/<name>/` on the dev server and `/m2d-engine/examples/<name>/` in the published build, because `BASE_URL` comes from the `base` option in `examples/vite.config.ts`.

```ts
import { bootProject } from 'm2d-engine';
import project from './m2d.project.json';
import * as definition from './game.ts';
import * as hooks from './hooks.ts';

await bootProject(document.getElementById('screen'), {
  project, definition, hooks,
  scenes: import.meta.glob('./scenes/*.json', { import: 'default' }),
  basePath: import.meta.env.BASE_URL + '<name>/'
});
```

## Registering it

1. Add the page to `rollupOptions.input` in `examples/vite.config.ts`.
2. Do not add a sprite generator. If a demo truly needs a procedural texture (the showcase's batching stress test does), add a generator function to `examples/scripts/generateSprites.ts`. Add a `case` for the example name in the `switch` at the bottom and a call in the all-examples branch. Then add a line for it in the plugin's `buildStart` in `examples/vite.config.ts`. The script exits with "Unknown example" for a name without a `case`.
3. Its runtime files ship when they sit in `assets/`, `textures/`, `models/`, `sounds/`, `music/` or `library/`, or are navmeshes in `scenes/`; a new kind of folder goes in `examples/scripts/siteFiles.ts`.
4. Make the main menu a UI scene named `mainMenu`: a `backdrop`, `menuItem` lines and their `effects`, a `transition` and `music` (see [UI scenes](../reference/scene-format#elements)). Give it a layout, a selection variant and a select effect no other example's menu uses; `knowledge-base/notes/demo-standards.md` has the rule.
5. Add a card and a controls section to `docs/examples/index.md`. The dev server's landing page, `examples/src/index.html`, gets a link too.
6. Give it a `game.ts` that exports `register(game)` (its actors, constraints and asset manifest) and optionally `GAME` (the options its simulation needs), and an `m2d.project.json` (`name`, `definition`, `initialScene`, `display`, `input.actions`, `choices` for what a player picks and keeps; `hooks` only if it has any). Boot `main.ts` with `bootProject`. `npm run editor examples/src/<demo>` then opens it, `examples/test/scenes.test.ts` loads its scenes in a headless game with those real classes, and `examples/test/idiom.test.ts` holds it to the rules above. A scene laid out by a script follows the `build*Scene.ts` pattern: the script is a seed (`scripts/seedScene.ts`) that writes the scene only when it is missing, run with `--missing` from the dev server's `buildStart`, so edits made in the editor are never overwritten. Also add its actors to `DEMO_ACTORS` in `examples/test/helpers.js`, for the structural pass, and give it a headless playthrough in `examples/test/` (`playHeadless` in the helpers boots it as the page does). `node scripts/driveEditor.ts examples` then opens every scene of it in the editor.

The examples register actors by class name with `game.registerActor(actor.name, actor)`, which is why `examples/vite.config.ts` builds with `minify: false`. Register under string names if you want to turn minification on.

The dev server and the build run the sprite generator with `--missing`, so they only create sprites that do not exist yet. Run `npm run generate-sprites` to regenerate changed artwork.

## Checking it

Run `npm run dev` and open the example. Run `audit_project` over MCP (or the editor's Problems panel) and fix what it finds. Run `npm test` and `npm run build`, then `npm run preview` to check the built site.

## Assets

Use free, open (CC0 or CC BY) textures, tilemaps, sprites and sounds rather than generating artwork in a script. Generated sprites look generated, and every demo is a showcase. Good sources are [OpenGameArt](https://opengameart.org) (filter by CC0 or CC BY), [ambientCG](https://ambientcg.com) for photographed materials and [Kenney](https://kenney.nl) for CC0 packs. Hollow Grove is the model: ambientCG ground, Wenrexa's painted trees, Owlish Media footsteps and Matthew Pablo's music, with only the living characters drawn in code.

3D models come from [Poly Haven](https://polyhaven.com) (CC0 photoscans), LOLIPOP's tree and bush packs on Sketchfab (CC BY 4.0) and the [Khronos sample assets](https://github.com/KhronosGroup/glTF-Sample-Assets), through a pipeline rather than by hand: `examples/scripts/fetchPolyHaven.ts` downloads a model's glTF, geometry and textures at a chosen resolution into the gitignored `examples/assets-src/` (through `packages/editor-host/src/pipeline/http.ts`, which asks again after a dropped connection, a timeout or a 408, 429 or 5xx, five attempts a second apart and doubling, and gives up at once on a 404 or malformed content), and `examples/scripts/compileModel.ts` decimates it into levels of detail and re-encodes its textures into `.glb` files under `examples/src/yard/models/ph/`. The file at the yard's default quality levels is what a scene's `assets.models` names; every other combination of levels goes in a folder beside it (see [Texture and model quality](../guide/display#texture-and-model-quality)). They are built, never committed. A photoscan is millions of triangles; never commit one as it comes. `npm run build-models` compiles the defaults four at a time, its textures on worker threads, and `npm run build-models -- --quality all` in `examples/` adds the other levels, as the dev server does; `node --max-old-space-size=4096 scripts/compileModel.ts <id>` recompiles one at every level (a tree's files take a couple of minutes and three or four gigabytes while it is cut). The textures the lot maps onto its roads and buildings (`TEXTURES` in `fetchPolyHaven.ts`) are fetched the same way as JPEGs into `examples/assets-src/polyhaven-textures/` and encoded to `.ktx2` under `examples/src/yard/textures/`, which is what a scene's `mesh.texture` names; never point a 3D scene at a JPEG or PNG surface map, which the GPU holds at four times the size. A modular kit (a fence, a set of poles, a fort) lays its parts out side by side for display, so it is not placed whole: `PIECES` in `fetchPolyHaven.ts` names the root nodes that make one piece, and the compiler keeps only those and stands the piece on its origin, one `.glb` per piece. A pack that brings its own levels (LOLIPOP's) is the same idea: `PACK_MODELS` in `compileModel.ts` names the node whose children `<node>_LOD0`, `<node>_LOD1`, ... and `<node>_Billboard` are one model's levels, and the compiler keeps them as they are, the billboard last, instead of making its own. Sketchfab downloads need an account, so nothing can fetch the packs: the repository holds a trimmed copy of each in `examples/sources/lolipop/`, only the models `PACK_MODELS` names, with colour maps as lossy WebP and normal and metallic-roughness maps near-lossless, and the compiler reads those. To change which models are used, download each pack as glTF from its page (`PACKS` lists them), unzip it into `examples/assets-src/lolipop/<pack>/pack/` and run `node scripts/trimPacks.ts`.

Record each pack's name, author, license and source URL in `THIRD_PARTY_NOTICES.md`, and add the music to `docs/examples/music-credits.md`. Keep the notice simple: one entry per pack, no per-file checksums and no counts of files or assets; counts go stale with the next addition. Resizing or re-encoding is fine; say so in the notice. Do not add assets whose redistribution terms are unknown. The `.gitignore` excludes raster images and `.mp3`/`.wav` by default, so a new asset folder needs a `!path` line there.
