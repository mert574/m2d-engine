/**
 * Compiles source models into what the game loads:
 * `node --max-old-space-size=4096 scripts/compileModel.ts [--quality all|default] [--missing] [ids...]`.
 * One model at a time is kind to memory; `buildModels.ts` runs several.
 *
 * Every model is built at each combination of the yard's quality levels
 * (`quality` in `src/yard/m2d.project.json`): the defaults to
 * `models/ph/<id>.glb`, which the scenes name, and the rest to a folder
 * per combination beside it (`models/ph/1k-70k/<id>.glb`), which the
 * settings menu's Texture and Model quality rows switch to. `--quality
 * default` builds only the first, as the published site and CI do.
 *
 * A photoscanned tree arrives as millions of triangles and nine 4k
 * textures, which no frame can afford per instance. For each model this
 * writes one `.glb` to `src/yard/models/ph/` holding a chain of levels of
 * detail — the mesh decimated with meshoptimizer to a budget for level 0
 * and to a fraction of it for each level after, under root nodes named
 * `LOD0`, `LOD1`, ... that the engine's glTF reader recognises — with the
 * textures resized to a cap and re-encoded as WebP, and the screen
 * coverage each level is drawn at written into `asset.extras.m2d.lods`.
 * The sources come from `scripts/fetchPolyHaven.ts`; the outputs are
 * ignored by git, rebuilt by `buildModels.ts`, and are what
 * `assets.models` in a scene names. The compiler itself is the editor
 * host's (`m2d-editor-host/pipeline/compile.ts`).
 *
 * Textures are KTX2 (Basis Universal, `KHR_texture_basisu`), which the
 * engine transcodes at load to whatever block-compressed format the GPU
 * has — a quarter of RGBA8's memory, with the mip chain in the file — so
 * the cap is 3072 where WebP had to stop at 2048; see `TEXTURE_CAP` for
 * why not 4096. Normal maps are UASTC with the encoder's normal-map
 * tuning, metallic-roughness and occlusion UASTC too (ETC1S's shared
 * codebook smears correlated channels), and colour maps ETC1S, which
 * reads fine for albedo at a fraction of the bytes. Block formats need
 * dimensions in whole 4px blocks at level 0, which the cap preserves for
 * the power-of-two sources Poly Haven ships and `roundToBlock` guards
 * for anything else.
 *
 * A build is encoder time. The decimation of even a four-million-triangle
 * scan is a minute; every 3072 UASTC texture at the encoder's default
 * effort is three quarters of one, and a tree carries nine. The levels
 * chosen below bring a texture to 3–13 s; `buildModels.ts` runs several
 * models at once on top of that.
 *
 * An encode that fails is an error, not a warning. The encoder plugin
 * catches its own failures and leaves the source image in place, which
 * is how a whole build once shipped 4k PNGs while every status said
 * KTX2; `assertEncoded` refuses to write such a file.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileVariants, type CompileResult, type ModelKind, type ModelOutput } from 'm2d-editor-host/pipeline/compile.ts';
import type { AssetInfo } from 'm2d-editor-host/pipeline/polyhaven.ts';
import { qualityVariants, variantUrl } from 'm2d-engine/quality';
import type { ProjectDeclaration } from 'm2d-engine/schema';
import { SOURCE_DIR, ASSETS, PIECES } from './fetchPolyHaven.ts';

/** Where the compiled lot models go; ignored by git, rebuilt by `buildModels.ts`. */
export const OUT_DIR = resolve(import.meta.dirname, '..', 'src', 'yard', 'models', 'ph');

/**
 * Bumped when what this script writes changes shape (texture format, LOD
 * layout); `buildModels.ts` rebuilds every model whose stamp disagrees.
 * 5: foliage levels thin whole cards, and cut-outs carry `m2d.foliage`.
 * 6: textures sized by kind (`TEXTURE_SIZE` in the compiler), not all at 3072.
 * 7: levels switch at distances by kind; far foliage is quads, a tree's last level a few thousand triangles.
 * 8: a tree's level 0 is 150k triangles, not 300k; clearcoat factors are kept.
 * 9: built at every quality level; level 0 keeps a floor of wood and thins foliage to whole cards; a quad shows only its own card.
 * 10: LOLIPOP's trees and bushes, with their own levels and billboards; nearly solid alpha maps opaque, a prop's solid parts thinned past its cut-outs, ground cover's draw distance.
 */
export const FORMAT = 10;

/** The levels the lot is built at: the yard project's `quality` block. */
export const QUALITY = (JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'src', 'yard', 'm2d.project.json'), 'utf8')) as ProjectDeclaration).quality ?? null;

/** Which files a build writes: every combination of the quality levels, or only the defaults. */
export type QualitySet = 'all' | 'default';

/**
 * Every file one model key is built to, with the caps its levels set:
 * all the combinations, or only the defaults.
 */
export function outputsOf(id: string, quality: QualitySet = 'all'): ModelOutput[] {
  return qualityVariants(QUALITY).filter((variant) => quality === 'all' || variant.folder === null).map((variant) => ({
    to: resolve(OUT_DIR, variantUrl(`${id}.glb`, variant.folder)),
    maxTextureSize: variant.levels.textures?.value ?? null,
    maxTriangles: variant.levels.models?.value ?? null
  }));
}

/**
 * Models whose textures outgrow their kind's size: the fort's pieces are
 * props, but a tower thirteen metres tall is seen across it.
 */
const TEXTURE_SIZES: Record<string, number> = { fort_tower: 2048, fort_wall: 2048, fort_corner: 2048, fort_gate: 2048 };

/** What kind of thing each source is, which sets its triangle budget. */
export const KINDS: Record<string, ModelKind> = {
  jacaranda_tree: 'tree', island_tree_02: 'tree', tree_small_02: 'tree', searsia_lucida: 'tree',
  fir_sapling_medium: 'tree', dead_tree_trunk_02: 'tree',
  island_tree_01: 'tree', island_tree_03: 'tree', pine_tree_01: 'tree', dead_tree_trunk: 'tree', tree_stump_01: 'tree',
  fir_sapling: 'tree', pine_tree: 'tree', pine_tree_b: 'tree', shrub_large: 'ground',
  grass_medium_01: 'ground', fern_02: 'ground', shrub_02: 'ground', nettle_plant: 'ground', dandelion_01: 'ground',
  shrub_01: 'ground', shrub_03: 'ground', grass_medium_02: 'ground', flower_gazania: 'ground', moss_01: 'ground',
  weed_plant_02: 'ground', periwinkle_plant: 'ground', dry_branches_medium_01: 'ground',
  boulder_01: 'rock', rock_moss_set_01: 'rock', namaqualand_boulder_02: 'rock',
  potted_plant_01: 'ground', potted_plant_02: 'ground'
};

/** Small plants strewn by the hundred, which nobody misses past a few dozen metres. */
const GROUND_COVER = new Set(['grass_medium_01', 'grass_medium_02', 'fern_02', 'flower_gazania', 'moss_01', 'nettle_plant', 'weed_plant_02', 'dandelion_01', 'dry_branches_medium_01', 'periwinkle_plant']);
const GROUND_COVER_DISTANCE = 35;

/** Where the packs downloaded from Sketchfab are unzipped, for `trimPacks.ts`; Sketchfab downloads need an account. */
export const PACK_DIR = resolve(import.meta.dirname, '..', 'assets-src', 'lolipop');

/** LOLIPOP's packs on Sketchfab (CC BY 4.0): trees and bushes that bring their own levels and a billboard. */
export const PACKS = {
  oak: { title: 'Oak trees pack (17var, LODs, seasons, gameready)', url: 'https://sketchfab.com/3d-models/oak-trees-pack-17var-lods-seasons-gameready-a5e4e64f9f1d4089bdcc6170a9333393' },
  pine: { title: 'Pine trees pack (lowpoly, game ready, LODs)', url: 'https://sketchfab.com/3d-models/pine-trees-pack-lowpoly-game-ready-lods-e1e9c07b8e2e445c943fec660beefba2' },
  bush: { title: 'Bush models pack (gameready, LODs)', url: 'https://sketchfab.com/3d-models/bush-models-pack-gameready-lods-f2d9ffd3e6a94cf0b9464ccd66a4c2f8' }
} as const;
export type Pack = keyof typeof PACKS;

/** A pack's committed copy, trimmed to the models used (`trimPacks.ts`), which the compiler reads. */
export const packSource = (pack: Pack): string => resolve(import.meta.dirname, '..', 'sources', 'lolipop', `${pack}.glb`);

/** Model keys cut from a pack: the pack, and the node whose children are the model's levels. */
export const PACK_MODELS: Record<string, { pack: Pack; node: string; kind: ModelKind }> = {
  ...variants('oak_medium', 'oak', (n) => `Medium_oak_tree__00${n}`, 2, 'tree'),
  ...variants('oak_small', 'oak', (n) => `Small_oak_tree__00${n}`, 2, 'tree'),
  ...variants('pine_big', 'pine', (n) => `Pine_big_${n}`, 2, 'tree'),
  ...variants('pine_medium', 'pine', (n) => `Pine_medium_${n}`, 2, 'tree'),
  ...variants('bush_big', 'bush', (n) => `Bush_big_00${n}`, 2, 'ground'),
  ...variants('bush_small', 'bush', (n) => `Bush_small_00${n}`, 2, 'ground')
};

function variants(key: string, pack: Pack, node: (n: number) => string, count: number, kind: ModelKind): Record<string, { pack: Pack; node: string; kind: ModelKind }> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`${key}_${i + 1}`, { pack, node: node(i + 1), kind }]));
}

/** The source a model key compiles from: itself, the kit a piece is cut from, or `lolipop:<pack>`. */
export const sourceOf = (id: string): string => PACK_MODELS[id] ? `lolipop:${PACK_MODELS[id].pack}` : PIECES[id]?.from ?? id;

/**
 * One of the lot's sources into `OUT_DIR`, at the given outputs. The
 * compiler itself is the editor host's (`m2d-editor-host/pipeline/compile.ts`),
 * which the editor's library import runs too; this names the lot's paths
 * and kinds. A key in `PIECES` compiles its kit with only the piece's nodes kept.
 */
export async function compileModel(id: string, outputs: ModelOutput[] = outputsOf(id)): Promise<CompileResult[]> {
  const cut = PACK_MODELS[id];
  if (cut) {
    return compileVariants({
      source: packSource(cut.pack), outputs, kind: cut.kind, label: `lolipop:${cut.pack}:${cut.node}`,
      name: PACKS[cut.pack].title, authors: ['LOLIPOP'], levelsOf: cut.node
    });
  }
  const source = sourceOf(id);
  const info = JSON.parse(readFileSync(resolve(SOURCE_DIR, source, 'info.json'), 'utf8')) as AssetInfo;
  return compileVariants({
    source: resolve(SOURCE_DIR, source, `${source}.gltf`),
    outputs,
    kind: KINDS[id] ?? 'prop',
    label: `polyhaven:${source}`,
    name: info.name,
    authors: Object.keys(info.authors ?? {}),
    keep: PIECES[id]?.keep ?? null,
    textureSize: TEXTURE_SIZES[id] ?? null,
    drawDistance: GROUND_COVER.has(id) ? GROUND_COVER_DISTANCE : null
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const args = process.argv.slice(2);
  const qualityArg = args.indexOf('--quality');
  const quality = (qualityArg >= 0 ? args[qualityArg + 1] : 'all') as QualitySet;
  if (!['all', 'default'].includes(quality)) throw new Error(`--quality: all or default, not '${quality}'`);
  const missing = args.includes('--missing');
  const named = args.filter((a, i) => !a.startsWith('--') && (qualityArg < 0 || i !== qualityArg + 1));
  const ids = named.length ? named : [...Object.keys(ASSETS), ...Object.keys(PIECES), ...Object.keys(PACK_MODELS)];
  let total = 0, files = 0;
  for (const id of ids) {
    const outputs = outputsOf(id, quality).filter((output) => !missing || !existsSync(output.to));
    if (!outputs.length) continue;
    const results = await compileModel(id, outputs);
    const bytes = results.reduce((sum, r) => sum + r.bytes, 0);
    total += bytes;
    files += results.length;
    const r = results[0]!;
    console.log(`${id}: ${(r.sourceTriangles / 1e3).toFixed(0)}k tris, ${results.length} file${results.length === 1 ? '' : 's'}, ${(bytes / 1e6).toFixed(1)} MB in ${results[results.length - 1]!.seconds.toFixed(1)} s`);
  }
  console.log(`${files} files, ${(total / 1e6).toFixed(0)} MB in ${OUT_DIR}`);
}
