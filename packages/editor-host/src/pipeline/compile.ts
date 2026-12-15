/**
 * The model compiler: a glTF source in, one `.glb` the engine loads out.
 *
 * A photoscanned model arrives as millions of triangles and several 4k
 * textures, which no frame can afford per instance. This writes one
 * `.glb` holding a chain of levels of detail — the mesh decimated with
 * meshoptimizer to a budget for level 0 (by `kind`) and to a fraction of
 * it for each level after, under root nodes named `LOD0`, `LOD1`, ... that
 * the engine's glTF reader recognises — with the textures capped and
 * encoded as KTX2 (Basis Universal), and the screen coverage each level
 * is drawn at in `asset.extras.m2d.lods`.
 *
 * It lives in the editor's host because the host runs the asset pipeline
 * for any project (the editor's library import); the examples' build
 * scripts call it with their own paths.
 *
 * Normal maps are UASTC with the encoder's normal-map tuning,
 * metallic-roughness and occlusion UASTC too (ETC1S's shared codebook
 * smears correlated channels), colour maps ETC1S. An encode that fails is
 * an error, not a warning: the encoder plugin catches its own failures and
 * leaves the source image in place, so `assertEncoded` refuses such a file.
 */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { NodeIO, getBounds } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { cloneDocument, mergeDocuments, dedup, weld, simplifyPrimitive, compactPrimitive, prune, textureCompress, unpartition } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import { ktx2Parallel } from './ktx2Pool.ts';
import { cardsOf, cardCosts, foliageLevel, alphaOf } from './foliage.ts';
import sharp from 'sharp';
import type { Document, Material, Node, Primitive, Transform, mat4, vec3 } from '@gltf-transform/core';
import type { Clearcoat, Specular } from '@gltf-transform/extensions';
import type { SimplifierFlags } from 'meshoptimizer/simplifier';
import type { FoliageOptions } from './foliage.ts';

/** Kinds of model, by their triangle budget. */
export const KIND_NAMES = ['tree', 'ground', 'rock', 'prop'] as const;
export type ModelKind = (typeof KIND_NAMES)[number];

/** A model to compile: what it is, and where its source is. */
export interface ModelSource {
  /** The glTF to compile. */
  source: string;
  kind?: ModelKind;
  /** What messages and the file call it; the source's path otherwise. */
  label?: string;
  name?: string;
  authors?: string[];
  /** The root nodes that make one piece of a kit; see `cutPiece`. */
  keep?: Array<string | RegExp> | null;
  /** The model's own largest texture side, over its kind's. */
  textureSize?: number | null;
  /**
   * The node holding the source's own levels, as children named
   * `<node>_LOD0`, `<node>_LOD1`, ... and `<node>_Billboard`: they are
   * kept as they are instead of made here. See `cutLevels`.
   */
  levelsOf?: string | null;
  /** Metres past which the model draws nothing at all, for ground cover; null draws it to the horizon. */
  drawDistance?: number | null;
}

/** One file to write, and the caps a game's quality level puts on it. */
export interface ModelOutput {
  to: string;
  maxTextureSize?: number | null;
  maxTriangles?: number | null;
}

export type CompileModelOptions = ModelSource & ModelOutput;

/** A level of detail, and the share of the screen's height it is drawn below. */
export interface LodInfo { triangles: number; coverage: number }

export interface CompileResult {
  id: string;
  to: string;
  bytes: number;
  sourceTriangles: number;
  lods: LodInfo[];
  seconds: number;
}

/**
 * Block-compressed formats need level-0 dimensions in whole 4px blocks;
 * shave anything that is not (none of Poly Haven's are) down to one.
 */
function roundToBlock(): Transform {
  return async (document) => {
    for (const texture of document.getRoot().listTextures()) {
      const size = texture.getSize();
      if (!size || (size[0] % 4 === 0 && size[1] % 4 === 0)) continue;
      const whole = (side: number): number => Math.max(4, Math.floor(side / 4) * 4);
      const width = whole(size[0]), height = whole(size[1]);
      const png = await sharp(texture.getImage()!).resize(width, height, { fit: 'fill' }).png().toBuffer();
      texture.setImage(png).setMimeType('image/png');
      console.warn(`${texture.getName() || texture.getURI()}: ${size[0]}x${size[1]} is not whole 4px blocks; resized to ${width}x${height}`);
    }
  };
}

/**
 * Refuse to write a model whose textures did not survive the encoder.
 *
 * The pool rejects an encode that fails, but a texture in a slot it does
 * not know (a material extension's) is skipped and would ship as the
 * source image — exactly what KTX2 was meant to replace. This turns that
 * into the error it is, naming what was left behind.
 */
function assertEncoded(document: Document, id: string): void {
  const left = document.getRoot().listTextures()
    .filter((texture) => texture.getMimeType() !== 'image/ktx2')
    .map((texture) => {
      const size = texture.getSize();
      return `${texture.getName() || texture.getURI() || 'unnamed'} (${texture.getMimeType()}, ${size ? size.join('x') : '?'})`;
    });
  if (!left.length) return;
  throw new Error(
    `${id}: ${left.length} texture(s) were not encoded as KTX2 and would ship uncompressed:\n  ${left.join('\n  ')}\n` +
    'The encoder plugin logs its failures as warnings above. A texture over ' +
    `${TEXTURE_CAP}px, or over Basis 2.5's 12,582,912-texel ceiling, is the usual cause.`);
}

/** Triangles level 0 may keep, by what the model is; the levels after are fractions of it. */
// A tree at 150k: level 0 is only ever seen within a few metres of its scale times twelve, and at 300k a canopy's cost was in leaves smaller than a pixel.
const BUDGET: Record<ModelKind, number> = { tree: 150_000, ground: 40_000, rock: 60_000, prop: 80_000 };

interface Level {
  distance: number;
  ratio: number;
  error: number;
  cards?: number;
  quads?: boolean;
}

/**
 * The levels of detail, by kind. `distance` is where a level takes over,
 * in metres from a model at its own size under a 60-degree view; the
 * compiler turns it into the screen coverage the renderer switches on, so
 * a model placed twice as large switches twice as far. `ratio` is the
 * share of level 0's triangles the wood, stone and everything opaque keep,
 * at the simplifier's `error` (a share of the mesh's extent); `cards` the
 * share of leaf cards kept, `quads` whether they become quads.
 *
 * Distances by kind, not one coverage for all: a barrel and a tree under
 * the same coverage switch at three and forty metres, and the barrel's
 * switch is right in front of the player. Foliage goes to quads first,
 * at a distance where a leaf is a few pixels and the change is invisible,
 * and is only thinned further out; the last level is a few thousand
 * triangles, so a tree two hundred metres off costs what one should.
 */
/**
 * Where each of a source's own levels takes over, by kind, as `LEVELS`'
 * distances are; the last is its billboard. A billboard is two crossed
 * cards, so it waits until a tree is a small share of the screen.
 */
const AUTHORED_DISTANCES: Record<ModelKind, number[]> = {
  tree: [0, 20, 45, 100],
  ground: [0, 8, 18, 40],
  rock: [0, 10, 25, 60],
  prop: [0, 10, 25, 60]
};

const LEVELS: Record<ModelKind, [Level, ...Level[]]> = {
  tree: [
    { distance: 0, ratio: 1, error: 0.01, cards: 1 },
    { distance: 12, ratio: 0.3, error: 0.02, cards: 1, quads: true },
    { distance: 30, ratio: 0.1, error: 0.05, cards: 0.35, quads: true },
    { distance: 70, ratio: 0.03, error: 0.12, cards: 0.12, quads: true },
    { distance: 150, ratio: 0.01, error: 0.25, cards: 0.04, quads: true }
  ],
  ground: [
    { distance: 0, ratio: 1, error: 0.01, cards: 1 },
    { distance: 6, ratio: 0.35, error: 0.03, cards: 1, quads: true },
    { distance: 15, ratio: 0.12, error: 0.08, cards: 0.4, quads: true },
    { distance: 35, ratio: 0.04, error: 0.2, cards: 0.15, quads: true }
  ],
  rock: [
    { distance: 0, ratio: 1, error: 0.01 },
    { distance: 10, ratio: 0.3, error: 0.02 },
    { distance: 25, ratio: 0.1, error: 0.05 },
    { distance: 60, ratio: 0.03, error: 0.15 }
  ],
  prop: [
    { distance: 0, ratio: 1, error: 0.01 },
    { distance: 10, ratio: 0.3, error: 0.02 },
    { distance: 25, ratio: 0.1, error: 0.05 },
    { distance: 60, ratio: 0.03, error: 0.15 }
  ]
};
/** tan(30 degrees): half the reference view's height at one metre. */
const REFERENCE_TAN = Math.tan(Math.PI / 6);

/** The share of the screen's height the model covers from `distance` metres, through the reference lens. */
function coverageAt(doc: Document, distance: number): number {
  const bounds = getBounds(doc.getRoot().listScenes()[0]!);
  return Math.hypot(...bounds.max.map((v, k) => v - bounds.min[k]!)) / 2 / (distance * REFERENCE_TAN);
}

/**
 * How much a surviving card may grow to stand in for the ones thinned
 * around it. Coverage would want 1/sqrt(cards); past this a leaf reads
 * as a paddle even at the distance its level is drawn at.
 */
const CARD_GROWTH = 3;

/**
 * The fewest cards thinning leaves a model with, across all its foliage.
 * A tree has tens of thousands of leaves and loses most of them far off
 * without looking thinner from there; a tuft of grass has a few hundred
 * blades, and at the same share it would be a handful.
 */
const MIN_CARDS = 120;

/** meshoptimizer, told to collapse across attribute seams and drop specks; see `reduceLevel`. */
const SEAMLESS: typeof MeshoptSimplifier = {
  ...MeshoptSimplifier,
  ready: MeshoptSimplifier.ready,
  simplify: (indices, positions, stride, target, error, flags: SimplifierFlags[] = []) => MeshoptSimplifier.simplify(indices, positions, stride, target, error, [...flags, 'Permissive', 'Prune'])
};

/** Leaf, needle and blade cards: whatever a cut-out material draws. */
const isFoliage = (prim: Primitive): boolean => prim.getMaterial()?.getAlphaMode() === 'MASK' && !!prim.getIndices();

/** The triangles a primitive draws. */
const trianglesOf = (prim: Primitive): number => (prim.getIndices()?.getCount() ?? prim.getAttribute('POSITION')!.getCount()) / 3;

const primitivesOf = (doc: Document): Primitive[] => doc.getRoot().listMeshes().flatMap((mesh) => mesh.listPrimitives());

/** How a primitive that is not foliage is thinned: by its own share, or the one share for all. */
type WoodRatio = number | ((prim: Primitive) => number);

/** How foliage is thinned to whole cards. */
type ThinPlan = Required<Omit<FoliageOptions, 'alpha'>>;

/**
 * Bring one level to its share. Level 0 is the source cut to its budget;
 * every level after is made from level 0, never from the source, so none
 * can cost more than it. (From the source, a pine's 409,000 needles —
 * which level 0's budget squeezes to 121,000 triangles in all — came back
 * as 818,000 triangles of quads.) Wood, stone and everything opaque are
 * simplified by `woodRatio` at the level's error; foliage is made by
 * `foliageLevel` (quads, then thinning), and what stays triangles is
 * reduced by `foliageRatio`, which past level 0 is 1: a leaf keeps the
 * shape level 0 gave it. `thin` is level 0's own foliage plan, when its
 * budget cannot hold every card (see `level0Split`).
 */
async function reduceLevel(doc: Document, level: Level, woodRatio: WoodRatio, foliageRatio: number, level0Error: number, thin: ThinPlan | null = null): Promise<void> {
  await MeshoptSimplifier.ready;
  const prims = doc.getRoot().listMeshes().flatMap((mesh) => mesh.listPrimitives().map((prim) => ({ mesh, prim })));
  const cards = prims.filter(({ prim }) => isFoliage(prim)).reduce((total, { prim }) => total + cardsOf(prim).length, 0);
  const keep = Math.min(1, Math.max(level.cards ?? 1, MIN_CARDS / Math.max(cards, 1)));
  const plan: ThinPlan = thin ?? { keep, grow: keep < 1 ? Math.min(1 / Math.sqrt(keep), CARD_GROWTH) : 1, quads: !!level.quads };
  for (const { mesh, prim } of prims) {
    const foliage = isFoliage(prim);
    if (foliage && (plan.keep < 1 || plan.quads)) foliageLevel(doc, mesh, prim, { ...plan, alpha: await alphaOf(prim.getMaterial()) });
    const ratio = foliage ? foliageRatio : (typeof woodRatio === 'function' ? woodRatio(prim) : woodRatio);
    // Past level 0, wood and stone may collapse across their uv seams: a
    // scan is cut into dozens of uv islands, every seam is a border the
    // strict simplifier will not cross, and a branch or a boulder stopped
    // at the same thirteen thousand triangles at every distance. Seen from
    // where those levels draw, a stretched texel at a seam is invisible.
    const simplifier = foliage || level.distance === 0 ? MeshoptSimplifier : SEAMLESS;
    if (ratio < 1 && prim.getIndices()?.getCount()) simplifyPrimitive(prim, { simplifier, ratio, error: foliage ? level0Error : level.error });
    // Thinning drops cards' triangles, not their vertices; the simplifier
    // compacts what it touches, and a thinned level 0 it never touches
    // would otherwise carry every vertex of the scan's foliage.
    else if (foliage && plan.keep < 1 && prim.getIndices()?.getCount()) compactPrimitive(prim);
    if (!prim.getIndices()?.getCount()) { mesh.removePrimitive(prim); prim.dispose(); }
  }
  await doc.transform(prune());
}
/**
 * The largest texture written, in pixels a side.
 *
 * Not 4096: Basis Universal 2.5 refuses more than 12,582,912 source
 * texels in one encode — a guard against OOM in its 32-bit wasm — and a
 * 4096 square is 16,777,216. The plugin catches that refusal and leaves
 * the image as it found it, so a 4k cap silently wrote PNGs. 3072 is
 * 9,437,184 texels, the largest whole-block size under the ceiling, and
 * three quarters of the source's side rather than half.
 */
const TEXTURE_CAP = 3072;
/**
 * The largest side each kind of model keeps, under the cap. A tree's leaf
 * atlas and a boulder's surface are seen up close and large; a bench, a
 * bin or a tuft of grass covers a few hundred pixels at most. At 3072
 * across the board the lot's eighty models held 2.8 GB of GPU textures
 * (a fence gate alone 75 MB), enough to crash a tab; `textureSize`
 * overrides this per model, for a big prop such as a fort's tower.
 */
export const TEXTURE_SIZE: Record<ModelKind, number> = { tree: 2048, rock: 2048, ground: 1024, prop: 1024 };

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

/**
 * What an alpha map actually is, from its own histogram.
 *
 * Poly Haven marks every material that has an alpha map `BLEND`,
 * whether it is a leaf card or a pane of glass. The difference matters
 * to the renderer: a cut-out wants masking, which is cheap, ordered and
 * casts a cut-out shadow, while blending a canopy of overlapping leaf
 * cards accumulates them into a bright haze and casts no shadow at all.
 * The map says which it is. A cut-out is largely *fully* transparent —
 * the card around the leaf — where translucency is graded everywhere
 * and nowhere empty.
 */
const ALMOST_ALL = 0.99;

function classifyAlpha(data: Uint8Array): 'OPAQUE' | 'MASK' | 'BLEND' {
  let transparent = 0;
  let opaque = 0;
  for (const value of data) {
    if (value < 16) transparent++;
    else if (value > 239) opaque++;
  }
  // Nothing is clear and next to nothing soft: an anti-aliased edge, not
  // glass. The chain-link fence's posts were blended for 0.03% of theirs.
  if (!transparent && opaque >= data.length * ALMOST_ALL) return 'OPAQUE';
  // A fifth of a leaf card is the leaf; the rest is hole.
  if (transparent / data.length >= 0.05) return 'MASK';
  return 'BLEND';
}

/**
 * Poly Haven's glTF textures are JPEGs, so a masked or blended material
 * arrives with an opaque colour map; its cut-out lives in a separate
 * `*_alpha` (or `*_opacity`) PNG the fetcher puts beside the textures.
 * Fold that into the colour's alpha channel, as PNG, for the encoder to
 * carry into KTX2 — and set the alpha mode the map's own histogram
 * calls for, since the source marks cut-outs and glass alike. A map
 * beside a material marked `OPAQUE` is read too: Pine Tree 01 ships its
 * twig cards' cut-out but marks the material opaque, and drew as sheets.
 */
export async function foldAlpha(doc: Document, dir: string): Promise<void> {
  const materials = doc.getRoot().listMaterials();
  for (const material of materials) {
    const texture = material.getBaseColorTexture();
    if (!texture) continue;
    // A material marked opaque takes an alpha map only when the colour
    // texture is its alone. Where several share one atlas, the map is the
    // marked one's: the street lamp's body, glass and bulb share a texture
    // and its opacity map is the glass's, and the body read it as its own
    // and drew the whole lamp blended.
    // By the image, not the texture object: a source may name one image
    // through two textures (the generator's body and glass do).
    if (material.getAlphaMode() === 'OPAQUE' && materials.some((other) => other !== material && other.getBaseColorTexture()?.getURI() === texture.getURI())) continue;
    const uri = texture.getURI();
    const diffuse = /_diff(_\dk)\.\w+$/;
    const candidates = diffuse.test(uri) ? ['alpha', 'opacity'].map((kind) => resolve(dir, uri.replace(diffuse, `_${kind}$1.png`))) : [];
    const alphaPath = candidates.find((path) => existsSync(path));
    if (!alphaPath) {
      if (material.getAlphaMode() !== 'OPAQUE' && !await classifyOwnAlpha(material)) console.warn(`${material.getName()}: ${material.getAlphaMode()} but no alpha map beside ${uri}; it will draw opaque`);
      continue;
    }
    // The map is an RGBA PNG with the mask in its colour. Interleave one
    // grey channel of it behind the colour's RGB by hand: sharp's channel
    // join came back three-channel for these files.
    const colour = await sharp(texture.getImage()!).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width, height } = colour.info;
    const alpha = await sharp(alphaPath).removeAlpha().resize(width, height).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    if (colour.info.channels !== 3 || alpha.info.channels !== 1) {
      throw new Error(`${uri}: expected RGB colour and a grey mask, got ${colour.info.channels} and ${alpha.info.channels} channels`);
    }
    // What the map is, not what the source claimed.
    const mode = classifyAlpha(alpha.data);
    if (mode !== material.getAlphaMode()) {
      console.log(`${material.getName()}: ${material.getAlphaMode()} -> ${mode} (from its alpha map)`);
      material.setAlphaMode(mode);
    }
    if (mode === 'MASK') material.setAlphaCutoff(0.5);
    // An opaque map carries nothing worth a fourth channel.
    if (mode === 'OPAQUE') continue;
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0, c = 0, a = 0; i < rgba.length; i += 4, c += 3, a++) {
      rgba[i] = colour.data[c]!; rgba[i + 1] = colour.data[c + 1]!; rgba[i + 2] = colour.data[c + 2]!; rgba[i + 3] = alpha.data[a]!;
    }
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    texture.setImage(png).setMimeType('image/png').setURI(uri.replace(/\.\w+$/, '.png'));
  }
}
/**
 * A colour map that carries its own alpha (Sketchfab's exports) sets its
 * material's alpha mode the way a map beside it does. False when it has none.
 */
async function classifyOwnAlpha(material: Material): Promise<boolean> {
  const image = sharp(material.getBaseColorTexture()!.getImage()!);
  if (!(await image.metadata()).hasAlpha) return false;
  const mode = classifyAlpha(await image.extractChannel(3).raw().toBuffer());
  if (mode !== material.getAlphaMode()) {
    console.log(`${material.getName()}: ${material.getAlphaMode()} -> ${mode} (from its colour map's alpha)`);
    material.setAlphaMode(mode);
  }
  if (mode === 'MASK') material.setAlphaCutoff(0.5);
  return true;
}

/** Material extensions the renderer reads: the reflectance, from the factors only. */
const READ_MATERIAL_EXTENSIONS = new Set(['KHR_materials_ior', 'KHR_materials_specular', 'KHR_materials_clearcoat']);

/**
 * Material data the renderer never reads goes. Specular and clearcoat
 * textures go (the renderer reads `KHR_materials_specular` as one
 * reflectance and `KHR_materials_clearcoat` as a strength and roughness,
 * from their factors), and so does every other material extension with
 * its maps: transmission, volume, sheen. They are bytes that draw
 * nothing, and no encode pass covers their slots, so they would ship as
 * PNG — Poly Haven's generator carries a specular map and its compost
 * bags a transmission map.
 */
function dropUnreadMaterialData(doc: Document): void {
  const dropped = new Set<string>();
  for (const material of doc.getRoot().listMaterials()) {
    for (const extension of material.listExtensions()) {
      const name = extension.extensionName;
      if (name === 'KHR_materials_specular') (extension as Specular).setSpecularTexture(null).setSpecularColorTexture(null);
      else if (name === 'KHR_materials_clearcoat') (extension as Clearcoat).setClearcoatTexture(null).setClearcoatRoughnessTexture(null).setClearcoatNormalTexture(null);
      else if (!READ_MATERIAL_EXTENSIONS.has(name)) { material.setExtension(name, null); dropped.add(name); }
    }
  }
  for (const extension of doc.getRoot().listExtensionsUsed()) if (dropped.has(extension.extensionName)) extension.dispose();
}
const triangles = (doc: Document): number => primitivesOf(doc).reduce((total, prim) => total + trianglesOf(prim), 0);

/** The least share of level 0's budget wood keeps, when it has that much. */
const WOOD_FLOOR = 0.4;

/**
 * What each of `sizes` keeps of a budget: all of itself, or an equal
 * share of what the ones smaller than their share leave. A pine's trunk
 * is four times its branches, and in proportion the branches kept a few
 * hundred triangles and its needles hung in the air.
 */
function fairShares<K>(sizes: Map<K, number>, budget: number): Map<K, number> {
  const kept = new Map<K, number>();
  let left = [...sizes].filter(([, count]) => count > 0);
  let remaining = budget;
  while (left.length) {
    const share = remaining / left.length;
    const small = left.filter(([, count]) => count <= share);
    if (!small.length) {
      for (const [key] of left) kept.set(key, share);
      break;
    }
    for (const [key, count] of small) { kept.set(key, count); remaining -= count; }
    left = left.filter(([, count]) => count > share);
  }
  return kept;
}

/**
 * How level 0's budget is shared between wood (everything opaque) and
 * foliage. In proportion, except that wood keeps at least `WOOD_FLOOR`
 * of the budget, or all of itself when it is less: a pine's needles
 * outnumber its trunk and branches sixty to one, and in proportion the
 * trunk kept a few hundred triangles and the branches none. Foliage the
 * budget is shared between its materials the same way, so a branch is not
 * starved by the trunk it hangs on. Foliage the budget cannot hold at two
 * triangles a card is thinned to whole cards,
 * as the far levels are, rather than simplified into the fragments of
 * cards it would otherwise become; the share kept is the budget over what
 * the cards cost whole, two triangles for a card that becomes a quad and
 * its own count for one that cannot (see `cardCosts`).
 */
async function level0Split(doc: Document, budget: number): Promise<{ woodRatio: WoodRatio; foliageRatio: number; thin: ThinPlan | null }> {
  let wood = 0, foliage = 0, cards = 0;
  /** Wood by the material it draws with, which is what a branch and a trunk are to each other. */
  const woodSizes = new Map<string, number>();
  const materialOf = (prim: Primitive): string => prim.getMaterial()?.getName() ?? '';
  for (const prim of primitivesOf(doc)) {
    const count = trianglesOf(prim);
    if (isFoliage(prim)) { foliage += count; cards += cardsOf(prim).length; continue; }
    wood += count;
    const material = materialOf(prim);
    woodSizes.set(material, (woodSizes.get(material) ?? 0) + count);
  }
  if (wood + foliage <= budget) return { woodRatio: () => 1, foliageRatio: 1, thin: null };
  const woodTarget = Math.min(wood, Math.max(budget * wood / (wood + foliage), budget * WOOD_FLOOR));
  const foliageTarget = budget - woodTarget;
  const shares = fairShares(woodSizes, woodTarget);
  const woodRatio = (prim: Primitive): number => {
    const material = materialOf(prim);
    const size = woodSizes.get(material);
    return size ? Math.min(1, shares.get(material)! / size) : 1;
  };
  if (!foliage || foliageTarget >= 2 * cards) return { woodRatio, foliageRatio: foliage ? foliageTarget / foliage : 1, thin: null };
  let whole = 0;
  for (const prim of primitivesOf(doc).filter(isFoliage)) {
    whole += cardCosts(prim, { quads: true, alpha: await alphaOf(prim.getMaterial()) });
  }
  const keep = Math.min(1, Math.max(MIN_CARDS / cards, foliageTarget / whole));
  return { woodRatio, foliageRatio: 1, thin: { keep, grow: Math.min(1 / Math.sqrt(keep), CARD_GROWTH), quads: true } };
}

/** Where a child of `root` stands in its levels: `_LOD<n>` at n, the billboard last, anything else null. */
function levelRank(name: string, root: string): number | null {
  if (!name.startsWith(`${root}_`)) return null;
  if (/_Billboard/.test(name)) return Infinity;
  const lod = /_LOD(\d+)$/.exec(name);
  return lod ? Number(lod[1]) : null;
}

/**
 * Keep one model's own levels out of a pack.
 *
 * A pack such as LOLIPOP's trees lays its models out side by side, each a
 * node whose children are its levels and its billboard, and lays those
 * out side by side too. The levels of the node named `root` become the
 * root nodes `LOD0`, `LOD1`, ... in order, the billboard last, each turned
 * and scaled as it stood in the world but moved so its own origin (the
 * trunk's foot) is at the origin; the rest goes.
 */
function cutLevels(doc: Document, root: string, id: string): void {
  const scene = doc.getRoot().listScenes()[0]!;
  const model = doc.getRoot().listNodes().find((node) => node.getName() === root);
  if (!model) throw new Error(`${id}: no node named ${root}`);
  const levels = model.listChildren()
    .map((node) => ({ node, rank: levelRank(node.getName(), root) }))
    .filter((level): level is { node: Node; rank: number } => level.rank !== null)
    .sort((a, b) => a.rank - b.rank);
  if (!levels.length) throw new Error(`${id}: ${root} has no children named ${root}_LOD<n> or ${root}_Billboard`);
  const roots = levels.map(({ node }, i) => {
    const world = node.getWorldMatrix();
    const origin = node.getWorldTranslation();
    const matrix = [...world.slice(0, 12), world[12] - origin[0], world[13] - origin[1], world[14] - origin[2], world[15]] as mat4;
    const level = doc.createNode(`LOD${i}`).setMatrix(matrix).setMesh(node.getMesh());
    for (const child of [...node.listChildren()]) level.addChild(child);
    return level;
  });
  for (const node of scene.listChildren()) scene.removeChild(node);
  for (const level of roots) scene.addChild(level);
}

/**
 * The chain of a source's own levels under one level-0 budget: the levels
 * over it are left out, so a lower model quality starts further down the
 * chain, each switching where `AUTHORED_DISTANCES` puts it.
 */
function keptLevels(base: Document, { kind, budget }: { kind: ModelKind; budget: number }): { doc: Document; lodInfo: LodInfo[]; sourceTriangles: number } {
  const doc = cloneDocument(base);
  const scene = doc.getRoot().listScenes()[0]!;
  const levels = scene.listChildren();
  const distances = AUTHORED_DISTANCES[kind] ?? AUTHORED_DISTANCES.prop;
  if (levels.length > distances.length) throw new Error(`${levels.length} levels, but a ${kind} has distances for ${distances.length}`);
  const counts = levels.map(nodeTriangles);
  const within = counts.findIndex((count) => count <= budget);
  const first = within < 0 ? levels.length - 1 : within;
  for (const level of levels.slice(0, first)) scene.removeChild(level);
  const kept = levels.slice(first);
  kept.forEach((level, i) => level.setName(`LOD${i}`));
  const bounds = getBounds(kept[0]!);
  const radius = Math.hypot(...bounds.max.map((v, k) => v - bounds.min[k]!)) / 2;
  const lodInfo = kept.map((_, i) => ({
    triangles: Math.round(counts[first + i]!),
    coverage: i === 0 ? 0 : radius / (distances[first + i]! * REFERENCE_TAN)
  }));
  return { doc, lodInfo, sourceTriangles: Math.round(counts[0]!) };
}

/** The triangles a node and everything under it draw. */
const nodeTriangles = (node: Node): number =>
  (node.getMesh()?.listPrimitives().reduce((total, prim) => total + trianglesOf(prim), 0) ?? 0)
  + node.listChildren().reduce((total, child) => total + nodeTriangles(child), 0);

/**
 * Cut one piece out of a kit.
 *
 * A modular source (a fence kit, a set of poles, a fort) lays its parts
 * out side by side for display, so placing the whole file puts a gate,
 * two corners and a loose bracket wherever a fence panel was wanted.
 * `keep` names the root nodes that make one piece (strings, or regular
 * expressions against the node name); the rest are dropped, and what is
 * left is moved so the piece stands on its origin — the ground at y 0,
 * centred in x and z — which is where a scene expects a prop to stand.
 */
function cutPiece(doc: Document, keep: Array<string | RegExp>, id: string): void {
  const scene = doc.getRoot().listScenes()[0]!;
  const matches = (name: string): boolean => keep.some((k) => (k instanceof RegExp ? k.test(name) : k === name));
  const kept: Node[] = [];
  for (const node of scene.listChildren()) {
    if (matches(node.getName())) kept.push(node);
    else { scene.removeChild(node); node.dispose(); }
  }
  if (!kept.length) throw new Error(`${id}: no root node matches ${keep.map(String).join(', ')}`);
  const min: vec3 = [Infinity, Infinity, Infinity];
  const max: vec3 = [-Infinity, -Infinity, -Infinity];
  for (const node of kept) {
    const b = getBounds(node);
    for (const i of [0, 1, 2] as const) { min[i] = Math.min(min[i], b.min[i]); max[i] = Math.max(max[i], b.max[i]); }
  }
  const shift: vec3 = [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2];
  for (const node of kept) {
    const t = node.getTranslation();
    node.setTranslation([t[0] + shift[0], t[1] + shift[1], t[2] + shift[2]]);
  }
}

/**
 * One source to one `.glb`: see `compileVariants`, which this is with a
 * single output. `textureSize` is the model's own largest side over its
 * kind's; `maxTextureSize` and `maxTriangles` cap the kind's and the
 * model's own sizes, as a game's quality levels do.
 */
export async function compileModel({ to, maxTextureSize = null, maxTriangles = null, ...model }: CompileModelOptions): Promise<CompileResult> {
  const [result] = await compileVariants({ ...model, outputs: [{ to, maxTextureSize, maxTriangles }] });
  return result!;
}

/**
 * One source to several `.glb` files at once, each under its own caps:
 * the texture side and level-0 triangles a game's quality levels name
 * (see core/quality.ts in the engine). The source is read once, each
 * distinct triangle budget's levels of detail are built once, and each
 * distinct texture is encoded once however many files share it, so the
 * nine files of three texture levels by three model levels cost about
 * three builds, not nine. The results are in the outputs' order.
 */
export async function compileVariants(
  { source, outputs, kind = 'prop', label, name, authors = [], keep = null, textureSize = null, levelsOf = null, drawDistance = null }: ModelSource & { outputs: ModelOutput[] }
): Promise<CompileResult[]> {
  const id = label ?? source;
  if (!existsSync(source)) throw new Error(`${id}: no source at ${source}`);
  const started = performance.now();
  const base = await readSource(source, { keep, levelsOf, id });
  const encoded: EncodedTextures = new Map();
  const results = new Array<CompileResult>(outputs.length);
  const byBudget = Map.groupBy(outputs.map((output, i) => ({ output, i })),
    ({ output }) => Math.min(BUDGET[kind] ?? BUDGET.prop, output.maxTriangles ?? Infinity));
  for (const [budget, group] of byBudget) {
    const levels = levelsOf ? keptLevels(base, { kind, budget }) : await buildLevels(base, { kind, budget });
    for (const { output, i } of group) {
      const side = Math.min(TEXTURE_CAP, textureSize ?? TEXTURE_SIZE[kind] ?? TEXTURE_SIZE.prop, output.maxTextureSize ?? Infinity);
      const bytes = await writeModel(cloneDocument(levels.doc), { to: output.to, side, kind, id, encoded, extras: { source: label ?? null, name: name ?? null, authors, sourceTriangles: levels.sourceTriangles, lods: levels.lodInfo, ...(keep && { piece: keep.map(String) }), ...(drawDistance && { drawnTo: coverageAt(base, drawDistance) }) } });
      results[i] = { id, to: output.to, bytes, sourceTriangles: levels.sourceTriangles, lods: levels.lodInfo, seconds: (performance.now() - started) / 1000 };
    }
  }
  return results;
}

/** The textures encoded so far, by image and settings. */
type EncodedTextures = Map<string, Uint8Array<ArrayBuffer>>;

/** The source as every output starts from it: cut to its piece, its unread data dropped, its cut-outs folded, welded. */
async function readSource(source: string, { keep, levelsOf, id }: { keep: Array<string | RegExp> | null; levelsOf: string | null; id: string }): Promise<Document> {
  const base = await io.read(source);
  if (keep) cutPiece(base, keep, id);
  if (levelsOf) cutLevels(base, levelsOf, id);
  dropUnreadMaterialData(base);
  await foldAlpha(base, dirname(source));
  // A cut piece leaves the kit's other meshes in the document, drawn by
  // nothing: pruned here, before the levels are built to a budget, they
  // neither take a share of it nor cost the time to simplify.
  await base.transform(prune(), dedup(), weld());
  return base;
}

/**
 * The chain of levels for one level-0 budget, folded into one document as
 * they are made — level 0's scene, then each level's roots under a node
 * named for it — with the source's textures, which `writeModel` sizes.
 * Level 0 is the welded source cut to its budget; every level after is
 * made from level 0 (see `reduceLevel`).
 */
async function buildLevels(base: Document, { kind, budget }: { kind: ModelKind; budget: number }): Promise<{ doc: Document; lodInfo: LodInfo[]; sourceTriangles: number }> {
  const sourceTriangles = triangles(base);
  const hasFoliage = primitivesOf(base).some(isFoliage);
  const lodInfo: LodInfo[] = [];
  const level0 = Math.min(sourceTriangles, budget);
  // The model's bounding sphere, which the renderer switches levels on.
  const bounds = getBounds(base.getRoot().listScenes()[0]!);
  const radius = Math.hypot(...bounds.max.map((v, k) => v - bounds.min[k]!)) / 2;
  const levels = LEVELS[kind] ?? LEVELS.prop;
  const split = await level0Split(base, level0);
  const [first, ...further] = levels;
  const out = cloneDocument(base);
  await reduceLevel(out, first, split.woodRatio, split.foliageRatio, first.error, split.thin);
  const level0Doc = cloneDocument(out);
  const scene = out.getRoot().listScenes()[0]!;
  const wrap = (children: Node[], name: string): void => {
    const node = out.createNode(name);
    for (const child of children) node.addChild(child);
    scene.addChild(node);
  };
  lodInfo.push({ triangles: Math.round(triangles(out)), coverage: 0 });
  wrap(scene.listChildren(), 'LOD0');
  for (const level of further) {
    // Wood never thins faster than the foliage it carries: at the first
    // switch a tree kept every leaf card and a third of its branches, and
    // the leaves hung in the air where the branches had been. A kind that
    // never thins its cards holds nothing back: a chain-link fence's posts
    // stayed whole at every distance for the wire between them.
    const doc = cloneDocument(level0Doc);
    await reduceLevel(doc, level, Math.max(level.ratio, hasFoliage ? level.cards ?? 0 : 0), 1, first.error);
    const count = Math.round(triangles(doc));
    // A level that saved little over the one before is not a level: skip it,
    // and the next, further out, may still save something.
    if (count >= lodInfo.at(-1)!.triangles * 0.8) continue;
    lodInfo.push({ triangles: count, coverage: radius / (level.distance * REFERENCE_TAN) });
    mergeDocuments(out, doc);
    const merged = out.getRoot().listScenes().slice(1);
    const children = merged.flatMap((s) => s.listChildren());
    for (const s of merged) { for (const child of s.listChildren()) s.removeChild(child); s.dispose(); }
    wrap(children, `LOD${lodInfo.length - 1}`);
  }
  return { doc: out, lodInfo, sourceTriangles };
}

/** One chain of levels with its textures at `side` and encoded, written to `to`. Returns its size in bytes. */
async function writeModel(
  out: Document,
  { to, side, kind, id, encoded, extras }: { to: string; side: number; kind: ModelKind; id: string; encoded: EncodedTextures; extras: Record<string, unknown> }
): Promise<number> {
  // The textures and materials the copies share, folded back together.
  // The resize runs as lossless PNG; the KTX2 encode is the lossy step.
  await out.transform(
    dedup(),
    textureCompress({ encoder: sharp, targetFormat: 'png', resize: [side, side] }),
    roundToBlock(),
    // On a pool of threads: see ktx2Pool.ts for the settings by slot.
    ktx2Parallel({ cache: encoded }),
    prune(),
    // The merged levels each brought a buffer; a .glb holds one.
    unpartition()
  );
  assertEncoded(out, id);
  // A tree's and ground cover's cut-outs are foliage, which the renderer
  // keeps from thinning with distance; a kit's chain-link is not.
  if (kind === 'tree' || kind === 'ground') {
    for (const material of out.getRoot().listMaterials()) {
      if (material.getAlphaMode() === 'MASK') material.setExtras({ ...material.getExtras(), m2d: { ...material.getExtras().m2d as object | undefined, foliage: true } });
    }
  }
  const asset = out.getRoot().getAsset();
  asset.extras = { ...asset.extras as object | undefined, m2d: extras };
  const glb = await io.writeBinary(out);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, glb);
  return glb.byteLength;
}
