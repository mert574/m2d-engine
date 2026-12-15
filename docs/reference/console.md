# Developer console

A Source-style drop-down console over two registries: **cvars** (named, typed engine state) and **commands** (verbs). It opens with backquote, completes with Tab, keeps history on the arrows, and mirrors the engine's own `console.*` logs so a failed sprite load is readable in-game.

```
> help
> cl_showfps 0
> g_timescale 0.25
> scene level1
```

The grammar is Quake's: a known command runs; a bare cvar prints its value; a cvar followed by a value sets it.

## CVars: `game.cvars`

A cvar is a setting: the engine's, or a knob the game offers the player beside them. What a player picks in the game and the simulation reads (the car, a difficulty) is a project [choice](../guide/editor#the-project-file), which a headless game and a server also hold.

From `core/console/cvars.ts`. A cvar is a name, a type, a way to read, a way to write and a description: the wiring every settings surface needs, done once. The settings menu is a view onto this registry.

```ts
game.cvars.register('g_difficulty', {
  type: 'string',
  choices: ['easy', 'normal', 'hard'],
  default: 'normal',
  persist: true,
  description: 'Enemy aggression and damage',
  onChange: (value) => applyDifficulty(value)
});
```

| Field | Meaning |
| --- | --- |
| `type` | `'number'`, `'boolean'` or `'string'` |
| `default` | Required unless `get` is given |
| `get`, `set` | Accessors over live engine state, so the cvar asks the engine rather than keeping a copy that can drift. `get` without `set` is read-only |
| `min`, `max` | Clamp for numbers |
| `choices` | Allowed values for strings |
| `persist` | Save to localStorage on change and replay at registration, scoped by the `saveId` engine option (default: the page's pathname). A stored value that no longer parses is dropped rather than left to wedge startup |
| `onChange(value, previous)` | Fires only when the value actually changes |
| `description` | One line for `help` and `find` |

| Method | Meaning |
| --- | --- |
| `get(name)`, `set(name, value, { save })` | Writes go through parsing, clamping and choice-checking, so a console typo cannot produce a state no menu could. `save: false` leaves what a persisted cvar saved as it was, for a tool that changes a setting and puts it back |
| `toggle(name)` | Booleans only |
| `reset(name)` | Back to the default |
| `list(filter)` | Names, sorted, filtered over name *and* description |
| `describe(name)`, `has(name)` | |

Boolean spellings accepted: `1/0`, `on/off`, `true/false`, `yes/no`.

### Engine cvars

Prefixes follow the Quake convention the completion is built around: `r_` render, `s_` sound, `g_` game, `cl_` client-side presentation, `prof` the profiler.

| Name | Type | Persists | Meaning |
| --- | --- | --- | --- |
| `r_resolution` | string | yes | `native`, a scale (`0.5`), or `WxH` (`960x540`). Defaults to `0.5` in a 3D game |
| `r_aspect` | `letterbox\|expand` | yes | |
| `r_worldfilter` | `linear\|nearest` | yes | |
| `r_fullscreen` | boolean | | |
| `r_showtools` | boolean | | Draw triggers, spawn points and other tool entities as colour-coded semi-transparent boxes in play, as the editor always does. `toggle r_showtools` flips it |
| `r_shownav` | boolean | | Draw the scene's baked [navmesh](./navigation) over the ground, one colour per nav agent: translucent polygons in 2D, a floating translucent surface in 3D |
| `r_cull` | boolean | | On by default: 2D entities outside the view issue no draws. Turn it off to tell a cull bug from a drawing bug — see [the camera guide](../guide/camera.md) |
| `r_debug` | boolean | | The renderer's debug overlay |
| `s_music` | number | yes | Music volume, 0 to 1. The settings menu's Music row |
| `s_effects` | number | yes | Sound effects volume, 0 to 1. The settings menu's Sound effects row |
| `r_shadows` | `off\|low\|medium\|high` | yes | 3D games only: the sun's shadow cascades, and how many spot lights and point lights cast |
| `r_textures`, `r_models` | the project's texture and model levels | yes | Only when the project declares `quality` and the game offers it: the level its models load at. Changing one reloads the models in place |
| `r_taa`, `r_ao`, `r_dof`, `r_motionblur`, `r_autoexposure`, `r_bloom`, `r_film` | boolean | yes | 3D games only: one switch per post-process stage. The scene sets the strengths |
| `r_msaa` | boolean | yes | 3D games only: 4x multisampling of the scene. Off draws one sample a pixel, for a weak GPU |
| `r_framepacing` | boolean | yes | 3D games only, on by default: the next frame is asked for only once the GPU has finished the last. A GPU that cannot keep up otherwise queues frames and the browser lets them out in bursts, a long gap and then a frame a few milliseconds later, which stutters at a frame rate that reads fine; paced, frames come evenly, for a little throughput |
| `g_paused` | boolean | | |
| `g_timescale` | number 0–10 | | `game.time.scale`. `0.5` is slow motion |
| `cl_showfps` | boolean | yes | The frame-rate readout |
| `cl_showpos` | boolean | yes | A `pos` line in the readout with the player's position, as `teleport` takes it: whole pixels in 2D, metres to a tenth in 3D (x, y up, z). Default on |
| `cl_statsexpanded` | boolean | yes | The readout's full counter list (F3) |
| `prof` | number 0–2 | | The [profiler](./profiler)'s level: 0 off, 1 records, 2 also times each [class](./profiler#class-costs) and slows the frame |
| `prof_freeze` | boolean | | Keep the recorded frames and stop recording. Turning it off records again from empty |
| `prof_overlay` | boolean | | The profiler's [overlay](./profiler#the-overlay) (Shift+F3). Sets `prof` to 1 while open if it was 0 |
| `prof_budget` | number | | Freeze the recording when a frame takes longer than this many milliseconds. 0 is no budget |
| `r_dbg_*` | boolean | | One per rendering feature: off skips its work, to measure what it costs. See [switches](./profiler#switches) |
| `net_log` | number 0–2 | | Net logging: 0 silent, 1 the connection's life, 2 leads, corrections and rates |
| `net_predict` | boolean | | Run the local avatar's movement early instead of waiting for the server |
| `net_interp` | number | | Extra ticks to draw remote entities behind the server, on top of the usual delay |

## Commands: `game.commands`

From `core/console/commands.ts`.

```ts
game.commands.register('give', {
  description: 'Grant an item to the player',
  usage: 'give <item> [count]',
  run(args, io) {
    const [item, count = '1'] = args;
    if (!item) return io.error('usage: give <item> [count]');
    inventory.add(item, Number(count));
    io.print(`gave ${count} ${item}`);
  }
});
```

`io` has `print`, `warn`, `error` and `clear`, so a command's output lands in the scrollback it was typed into. A command that throws is reported as an error line, not a crash. Arguments are split on whitespace with double quotes honoured (`echo "two words"`).

Built-ins: `help [name]`, `find <text>`, `cvars [filter]`, `set`, `toggle`, `reset`, `echo`, `clear`, `scene <name>`, `scenes`, `entities`, `noclip`, `teleport`, `net`, `prof_print`, `prof_capture [frames]`, `prof_export [file]`, `prof_costs [rounds]`, `prof_memory [items]`.

`prof_print` prints what the [profiler](./profiler) recorded: CPU and GPU time, counts and the slowest classes. `prof_capture` and `prof_export` record frames and save them as a trace: see [traces](./profiler#traces). `prof_costs` measures what each rendering feature costs the scene: see [feature costs](./profiler#feature-costs). `prof_memory` prints the GPU memory the renderer holds: see [GPU memory](./profiler#gpu-memory).

`net` prints the connection: who, how fast, how far behind and how often corrected.

`noclip` toggles the player's collision mask to nothing, so `game.player` walks through everything, and sets `entity.noclip` for the game to read: a character that checks it can fly, as the yard's hero does. A character body with an empty mask is also out from under gravity, since there is no floor left to absorb it. The mask is restored when toggled off.

`teleport <x> <y>` in 2D and `teleport <x> <y> <z>` in 3D move `game.player` to that point and stop it there. The numbers are the readout's `pos` line, so a place read off the screen can be typed back. It moves the body outside the tick, so it is for testing and debugging, as `noclip` is.

`execute(line, io)` runs one line; `complete(line)` returns completions for the first token across commands and cvars together, or a string cvar's `choices` for its value.

## The console: `game.console`

From `core/console/devConsole.ts`. Mounted unless the `devConsole` engine option is `false`; the registries exist either way.

| Key | Effect |
| --- | --- |
| ` (backquote) | Open / close. Configurable via the `hotkey` option |
| Enter | Run the line |
| Tab | Complete. One match completes outright; several extend to the common prefix and print the choices |
| ↑ / ↓ | History, keeping the line being typed |
| ←/→, Home, End, Backspace, Delete | Edit |
| PageUp / PageDown, wheel | Scroll the scrollback |
| Escape | Close |

While open it captures **every key** (it sits in `game.ui.debug` with `captureAll`, routed before any screen) but it is not modal: pointer input outside its panel falls through, so the game and its menus stay clickable underneath. Key releases still reach the game, so a key held when it opened does not stick. Because the engine suppresses the browser default of any key it consumes, typing in the console cannot scroll the page or trigger find-in-page.

Typing reads `event.key`, the character the player's layout produced, which is the engine's one sanctioned use of layout-dependent input; game bindings stay on physical `event.code`.

`game.console.execute('...')` scripts it; `append(text, kind)` writes a line (`kinds: 'print' | 'warn' | 'error' | 'debug' | 'input'`).

### console.* capture

While mounted, the global `console.log/info/debug/warn/error` are wrapped (and forwarded), so engine warnings land in the scrollback. The first mounted console on a page wins; `destroy()` restores the originals. Pass `captureConsole: false` to leave the globals alone.
