# Light baking

Goal: precomputed lighting for the static parts of a 3D scene, as realistic as a path tracer makes it, baked once in the editor and read at no cost at runtime. Roadmap line: "Light baking".

## Decisions

- **Planned, not started** (owner, 15 Dec 2026): investigate and put on the roadmap; built later as a project of its own. The owner targets maximum realism, since the cost is paid once.
- **The bake runs outside the browser** (owner, 15 Dec 2026): in Node, calling a local executable where that is the better tool (Cycles headless). No WebGPU path tracer of our own.
- **The day cycle is baked at several states and blended** (owner, 15 Dec 2026): as many intermediate states as look right (4, 8, 16), the runtime blending the two either side of the time of day.

## Investigation (15 Dec 2026)

- **Engines.** Unity, Godot, mobile, VR and stylised games still bake. Unreal 5 defaults to Lumen, which is fully dynamic and switches lightmaps off when on; static lights live only in lightmaps, so the two do not mix. Real-time global illumination is chosen for a moving sun and a changing world, not because baked lighting looks worse.
- **What it buys here.** A baked lamp is one texture read: no clustered light, no shadow cube, and soft bounce light the renderer has none of. The lot's lamps cost 6.5 ms of frame in the costs table (Radeon, milestone 7).
- **What it costs here.**
  - The lot has a day cycle (afternoon, dusk): one bake per state, blended between them.
  - Moving things (the fox, NPCs) need light probes or an irradiance volume for bounce light, and real-time direct shadows near lamps or they float.
  - Props are instanced by the thousand (one prefab, many spots). A lightmap is per instance, so small and numerous props (ground cover, litter, crates) take probes; lightmaps go on the large static surfaces (ground, walls, buildings, roads).
  - A lightmap needs a second, non-overlapping texture layout per mesh. Poly Haven and LOLIPOP ship none.
  - Download size: lightmaps for a 400 m lot, per day state.
- **Lightmap UVs: ready-made.** glTF Transform (in the tree, 4.5.1) has `unwrap()`, which runs xatlas through `watlas` (WebAssembly) and writes a chosen `TEXCOORD_n`. The compiler can write `TEXCOORD_1` for the models that get lightmaps. Cost by model size is not yet measured.
- **The baker.** For maximum realism, Blender's Cycles run headless (`blender -b -P bake.py`), from a Node script: GPU path tracing, Open Image Denoise built in, on Windows, macOS and Linux. It is an optional install, as the asset import plan already allows Blender. `lightmap-bakery` (Python, Cycles) is a starting point to read; it joins meshes, so static objects only. Building a WebGPU path tracer of our own is the alternative, and the larger job.

## Open questions

- Probes: a grid baked with the lightmaps, sampled per instance or per pixel.
- Where bakes live: built assets like the models (cached by CI) or committed.

Related: [[3d]], [[profiler]], [[asset-import]]
