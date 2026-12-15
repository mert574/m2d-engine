import { BaseRenderer } from './baseRenderer.ts';
import { WebGLRenderer } from './webglRenderer.ts';
import { identityViewport } from '../viewport.ts';
import { webgpuDevice } from './webgpu/device.ts';
import {
  SKY_SHADER, SHADOW_SHADER, SHADOW_SKINNED_SHADER, MESH_SHADER, MESH_SKINNED_SHADER, CULL_SHADER, PARTICLE_SHADER, MAX_PARTICLE_FIELDS,
  LIGHT_CLUSTER_SHADER, FRAME_UNIFORM_FLOATS, FRAME_OFFSETS, MATERIAL_UNIFORM_FLOATS, MAX_CASCADES,
  MAX_SPOT_SHADOWS, MAX_POINT_SHADOWS, POINT_SHADOW_NEAR, MAX_CULL_PASSES, MAX_VIEWS, CLUSTER_COUNT, CLUSTER_CAPACITY
} from './webgpu/shaders/index.ts';
import { TextureCache3D } from './webgpu/textures.ts';
import { PipelineVariants } from './webgpu/variants.ts';
import { featureName, shaderFeatures, withoutFeatures } from './shaderFeatures.ts';
import { initBasis, bestTranscodeTarget, transcodeKTX2 } from './webgpu/basis.ts';
import { setKTX2Decoder } from '../gltf.ts';
import { Environment } from './webgpu/environment.ts';
import { PostPipelines, PostPass } from './webgpu/post.ts';
import { WebGPUSources, type RecordReason, type ShadowKind } from './webgpu/sources.ts';
import type { Profiler } from '../profiler/profiler.ts';
import { Frame3D, INSTANCE_FLOATS, LIGHT_FLOATS, MAX_LIGHTS } from './frame3d.ts';
import { renderSwitch, type RenderSwitch } from './switches.ts';
import type { Camera3DLike, FrameCamera, Geometry3D, Group, Light3D, Material3D, StaticBatch } from './frame3d.ts';

/** The camera members this renderer reads; `FrameCamera` and `Camera3D` both satisfy it. */
interface RenderCamera {
  viewProjection?: Float32Array | null;
  inverseViewProjection?: Float32Array | null;
  view?: Float32Array | null;
  position?: { x: number; y: number; z: number };
  fov?: number;
  aspect?: number;
  near?: number;
  far?: number;
}
import type { Filter, RendererInitOptions, RendererStats } from './baseRenderer.ts';
import type { Viewport } from '../viewport.ts';
import type { Model } from '../gltf.ts';

/** A typed-array upload into a fresh GPU buffer; see `#geometry`. */
type UploadFn = <A extends Float32Array | Uint8Array | Uint16Array | Uint32Array>(array: A, usage: GPUBufferUsageFlags, label: string) => GPUBuffer;
import type { DecodedImage } from '../gltf.ts';
import type { LutImage } from './webgpu/post.ts';
import * as mat4 from './geometry/mat4.ts';

/** A geometry's GPU copy, uploaded on first sight and cached by identity. */
interface GpuGeometry {
  positions: GPUBuffer;
  normals: GPUBuffer;
  uvs: GPUBuffer;
  tangents: GPUBuffer;
  colors: GPUBuffer | null;
  morphGroup: GPUBindGroup | null;
  vertices: number;
  skinned: boolean;
  joints: GPUBuffer | null;
  weights: GPUBuffer | null;
  index: GPUBuffer;
  count: number;
  format: GPUIndexFormat;
}

/** One live view of the world; `views[0]` is the game's canvas. */
export interface View3D {
  canvas: HTMLCanvasElement;
  context: GPUCanvasContext;
  /** The view's own camera; null means `frame.camera`. */
  camera: RenderCamera | null;
  post: PostPass;
  colorTextures: GPUTexture[];
  colorViews: GPUTextureView[];
  depthTexture: GPUTexture | null;
  clusterCountBuffer: GPUBuffer;
  clusterIndexBuffer: GPUBuffer;
  sceneBindGroup: GPUBindGroup | null;
  clusterBindGroup: GPUBindGroup | null;
  previousViewProjection: Float32Array;
  previousValid: boolean;
  currentTexture: GPUTexture | null;
  worldWidth: number;
  worldHeight: number;
  /** The content rectangle the composite writes; null fills the canvas. */
  rect: number[] | null;
}

/** One group of the frame's layout: a geometry and material over a range of instances. */
interface LayoutGroup {
  gpu: GpuGeometry;
  near: number;
  bounds: Bounds;
  /** Its instances binned by place; see `binCells`. */
  cells: Float32Array[];
  /** Whether it has instances of its own this frame, which may have moved since the last; a batch's stay put. */
  moving: boolean;
  /** Lower and upper screen coverage its instances draw at. */
  lod: [number, number];
  material: GPUBindGroup;
  doubleSided: boolean;
  transparent: boolean;
  /** A `mask` material, drawn with the pipelines that cut its edge. */
  cutout: boolean;
  centroid: number[] | null;
  start: number;
  count: number;
}

interface Bounds { min: number[]; max: number[] }

/** What `#assemble` lays out for the frame's passes. */
interface Layout {
  groups: LayoutGroup[];
  total: number;
  copies: { buffer: GPUBuffer; offset: number; count: number }[];
  passCount: number;
  /** The passes' slots, then each camera view's fading slots (see `fadingSlot`). */
  slotCount: number;
  /** Whether any group has a neighbouring level to fade with. */
  fades: boolean;
  /** Per slot and group, 1 where the cull can find nothing to draw. */
  hidden: Uint8Array;
}

/** What a pass may see of the scene; `NO_LIMITS` for a camera's own pass. */
interface PassLimits {
  reach?: number;
  sphere?: { x: number; y: number; z: number; r: number } | null;
}

/** One shadow map to draw: its target layer, its light matrix, and its limits. */
interface ShadowPass3D extends PassLimits {
  kind: ShadowKind;
  view: GPUTextureView;
  matrix: Float32Array;
  /** A sun cascade's half-width: a caster there is drawn at no finer a level than its share of it asks. */
  halfWidth?: number;
}

/** What `#planShadows` returns for a frame. */
interface ShadowPlan {
  cascades: { matrix: Float32Array; split: number; radius: number }[];
  spots: { matrix: Float32Array; index: number }[];
  points?: { index: number; range: number }[];
  passes: ShadowPass3D[];
}

/** A staging slot the statistics read back through. */
interface StagingSlot {
  buffer: GPUBuffer | null;
  size: number;
  pending: boolean;
  layout?: { passCount: number; viewCount: number; indexCounts: number[] };
}

/** A recorded pass: the bundle and what it was recorded over. */
interface BundleEntry {
  bundle: GPURenderBundle;
  binds: GPUBindGroup[];
  skipped: number;
  draws: number;
  changes: number;
}

/** What a pass draws with: encodes both render passes and bundle encoders. */
type PassEncoder = GPURenderPassEncoder | GPURenderBundleEncoder;

/**
 * The 3D renderer, on WebGPU.
 *
 * It is a different kind of renderer from the 2D backends. They are
 * immediate-mode: an entity calls `drawSprite` and the call is batched and
 * drawn. A 3D frame cannot be drawn that way — the shadow pass needs every
 * caster before the main pass shades anything — so this renderer is
 * *retained*: once a frame the engine hands it a `Frame3D` describing
 * everything to draw, and `render(frame)` draws it.
 *
 * It extends `BaseRenderer` for the parts that are not about drawing — the
 * viewport, the statistics, the debug flag — and so that the 2D primitives
 * fail loudly if anything calls them. `dimensions` is how the engine tells
 * the two kinds apart.
 *
 * **The frame**, in passes:
 *
 *   0. the environment, when the sky changed: the sky baked to a cubemap,
 *      prefiltered for reflections and convolved for diffuse (environment.js);
 *   0b. the cull: one compute pass tests every instance's bounding sphere
 *      against the planes of every pass below and writes each pass's
 *      indirect draw arguments and the list of instances it draws;
 *   1. shadow maps: the sun's cascades, each an orthographic box fitted
 *      to a slice of the view frustum and snapped to its own texels so the
 *      shadows hold still as the camera moves, then a perspective map for
 *      each of the nearest shadowed spot lights; every caster, depth only;
 *   2. the sky: one full-screen triangle, gradient and sun disc;
 *   3. the meshes: one indirect instanced, indexed draw per geometry and
 *      material, over the instances the cull kept, shaded with a metallic-roughness model under the sun, the point
 *      and spot lights and the environment, with the shadow maps, into
 *      four targets: direct light, indirect light, normal and depth, and
 *      velocity;
 *   4. post: occlusion, resolve with fog, temporal anti-aliasing, depth of
 *      field, motion blur, auto exposure, bloom, and the composite that
 *      tonemaps, grades and encodes to the canvas (post.js).
 *
 * Passes 2 and 3 render in high range at 4x MSAA, with a sub-pixel jitter
 * for the anti-aliasing, and resolve into the post pass's targets. The
 * `effects` flags, set by the `r_*` cvars, say which post stages run.
 * Geometry, images and materials are uploaded once each and cached by
 * identity. The instance buffer is laid out per frame, one contiguous
 * range per group: a group's per-frame records are written from the CPU
 * and its resident `StaticBatch` records are copied GPU-to-GPU from a
 * buffer uploaded once, so a level's props cost the CPU nothing a frame.
 *
 * **Statistics.** How many instances each pass drew is decided on the GPU,
 * so `stats.drawn`, `casters` and `triangles` come back a frame late
 * through a staging buffer, and only while someone asks for GPU times.
 *
 * **The HUD.** A canvas holds one context, so the UI pass cannot share this
 * renderer's canvas. The renderer makes a second canvas, laid exactly over
 * the first and transparent to pointer events, and runs the WebGL2 backend
 * on it unchanged; `uiBackend` is what `game.uiRenderer` wraps. Input and
 * fullscreen still target the original canvas.
 */

const SAMPLES = 4;
const HDR_FORMAT: GPUTextureFormat = 'rgba16float';
/** What a render bundle for each kind of pass must be recorded against: its attachments' formats. */
const SHADOW_BUNDLE: GPURenderBundleEncoderDescriptor = Object.freeze<GPURenderBundleEncoderDescriptor>({ colorFormats: [], depthStencilFormat: 'depth32float', sampleCount: 1 });
const mainBundle = (samples: number): GPURenderBundleEncoderDescriptor =>
  Object.freeze<GPURenderBundleEncoderDescriptor>({ colorFormats: MAIN_TARGETS.map(({ format }) => format), depthStencilFormat: 'depth24plus', sampleCount: samples });

/** How the main pass is built: what its switches asked for when its pipelines and targets were last made. */
interface MainPassShape {
  samples: number;
  normalDepth: boolean;
  velocity: boolean;
}

const sameShape = (a: MainPassShape, b: MainPassShape) => a.samples === b.samples && a.normalDepth === b.normalDepth && a.velocity === b.velocity;

/**
 * What the `r_shadows` setting buys: cascade count and size for the sun,
 * how many spot lights get a map and at what size.
 */
export const SHADOW_QUALITY = Object.freeze({
  off: { cascades: 0, sunSize: 1, spots: 0, spotSize: 1, points: 0, pointSize: 1 },
  low: { cascades: 2, sunSize: 1024, spots: 1, spotSize: 512, points: 2, pointSize: 128 },
  // A shadow cube's faces track the spot maps at half their size on
  // high and a quarter below, as the owner asked: six faces a light is
  // where the memory and the fill go — but the fill is paid only when a
  // cube's casters change (see #planShadows), so the *count* can afford
  // several. One cube in a yard of lamps meant only the single nearest
  // lamp ever cast, popping from lamp to lamp as the camera moved; a lot
  // lit on an 18 m lamp grid has half a dozen lamps in any view.
  medium: { cascades: 3, sunSize: 2048, spots: 2, spotSize: 1024, points: 6, pointSize: 256 },
  high: { cascades: 4, sunSize: 2048, spots: 4, spotSize: 1024, points: 8, pointSize: 512 }
});

/** A lamp's shadow is full once it puts this many times the light on the camera of the strongest lamp without one. */
const POINT_SHADOW_FADE = 2;
/** How long a lamp's shadow takes to fade fully in or out. */
const POINT_SHADOW_EASE_SECONDS = 0.25;

/** Where the cascade splits fall between linear and logarithmic spacing. */
const CASCADE_LAMBDA = 0.6;

/** The 3D renderer's statistics, over the base set. */
export interface Stats3D extends RendererStats {
  instances: number;
  /** What the GPU's cull kept. Null while nobody asks for GPU times. */
  drawn: number | null;
  casters: number | null;
  triangles: number | null;
  /** Triangles drawn into every shadow map. */
  casterTriangles: number | null;
}

export class WebGPURenderer extends BaseRenderer {
  #sources = new WebGPUSources(this.profiler, this.memory);
  /**
   * The cull's memory of each camera view's instances: whether each was
   * in its level's range and since when (fadeState in the cull). It
   * names instances by index, so it is forgotten whenever the instances'
   * order may have changed: the groups' starts or level ranges, the views
   * or the switch.
   */
  #fadeState: { buffer: GPUBuffer | null; capacity: number; key: Uint32Array; clear: number } = { buffer: null, capacity: 0, key: new Uint32Array(0), clear: 0 };
  /** Per group, until when (seconds) draw skipping keeps its fading draws: see #hideEmptyGroups. */
  #fadeOpen = new Float64Array(0);
  /** Where the camera was, and its tanY, when draw skipping last looked: how far an instance's coverage can have moved since. */
  #fadeCamera = { x: 0, y: 0, z: 0, tanY: 0 };
  #switch = {
    sky: renderSwitch('sky', 'The sky behind the meshes'),
    opaque: renderSwitch('opaque meshes', 'Opaque meshes in the main pass; their shadows stay'),
    transparent: renderSwitch('transparent meshes', 'Blended meshes in the main pass; their shadows stay'),
    particles: renderSwitch('particles', 'Particle fields'),
    lights: renderSwitch('point and spot lights', 'Every point and spot light, and their shadows'),
    rebakes: renderSwitch('environment rebakes', 'Baking the environment again when the sky changes; the first bake stays'),
    normalMaps: renderSwitch('normal maps', 'Normal maps, in the mesh shaders'),
    reflections: renderSwitch('reflections', 'The environment\'s specular reflection and the clear coat\'s, in the mesh shaders'),
    fog: renderSwitch('fog', 'Fog by depth, in the resolve shader'),
    film: renderSwitch('film', 'Vignette and grain, in the composite shader; r_film only zeroes their strengths'),
    msaa: renderSwitch('msaa', '4x multisampling of the main pass: off draws one sample a pixel'),
    normalDepth: renderSwitch('normal depth', 'The main pass\'s normal and depth target; ambient occlusion, depth of field and fog go with it', ['fog']),
    velocity: renderSwitch('velocity', 'The main pass\'s velocity target; temporal anti-aliasing and motion blur go with it'),
    drawSkipping: renderSwitch('draw skipping', 'Leaving out the draws the cull will leave empty: off issues every group in every pass'),
    shadowDetail: renderSwitch('shadow detail', 'A caster\'s level of detail in a sun cascade from how much of that map it covers: off casts at the camera\'s level'),
    levelFade: renderSwitch('level fade', 'Cross-fading an instance that crosses between two levels of detail, with a dither over 0.4 s: off switches at once')
  };
  #switches = Object.values(this.#switch);
  /** The switches that cut code from a shader, compiled without it on first use. */
  #shaderSwitches = [this.#switch.normalMaps, this.#switch.reflections, this.#switch.fog, this.#switch.film];
  #meshVariants: PipelineVariants<MeshPipelineSet> | null = null;
  /** What the main pass's pipelines and targets were built for. */
  #mainPass: MainPassShape = { samples: SAMPLES, normalDepth: true, velocity: true };
  /** Builds the sky, mesh and particle pipelines for `#mainPass`; set by `#createResources`. */
  #buildMainPipelines: (() => void) | null = null;
  #mainBundle = mainBundle(SAMPLES);
  /** The post stages that run: the player's choices, less those whose target a switch took away. */
  #effectsInUse: WebGPURenderer['effects'] = { taa: true, ao: true, dof: true, motionBlur: true, autoExposure: true, bloom: true, film: true, msaa: true };
  /** Set by the base constructor and widened by this one's `Object.assign`. */
  declare stats: Stats3D;
  /** Settles when the GPU has finished every frame submitted so far; null once it has. The game loop waits on it (`r_framepacing`). */
  framesDone: Promise<void> | null = null;
  canvas: HTMLCanvasElement | null;
  device: GPUDevice | null;
  context: GPUCanvasContext | null;
  format: GPUTextureFormat | null;
  overlayCanvas: HTMLCanvasElement | null;
  uiBackend: WebGLRenderer | null;
  frameUniform: GPUBuffer | null;
  frameData: Float32Array;
  sceneBindGroupLayout: GPUBindGroupLayout | null;
  lightingBindGroup: GPUBindGroup | null;
  environment: Environment | null;
  postPipelines: PostPipelines | null;
  views: View3D[];
  lightBuffer: GPUBuffer | null;
  lightData: Float32Array;
  materialBindGroupLayout: GPUBindGroupLayout | null;
  textures: TextureCache3D | null;
  materialCache: WeakMap<Material3D, GPUBindGroup>;
  defaultMaterial: GPUBindGroup | null;
  skyPipeline: GPURenderPipeline | null;
  shadowPipeline: GPURenderPipeline | null;
  meshPipelines: GPURenderPipeline[][] | null;
  /** The mesh pipelines that cut a `mask` material's edge; `meshPipelines` never discard, and so test depth early. */
  cutoutPipelines: GPURenderPipeline[][] | null = null;
  fadingPipelines: GPURenderPipeline[][] | null = null;
  /** The shadow pipelines for a `mask` caster, by skinned; the others are depth only. */
  shadowCutoutPipelines: GPURenderPipeline[] | null = null;
  transparentPipelines: GPURenderPipeline[][] | null = null;
  transparentBackPipelines: GPURenderPipeline[] | null = null;
  shadowSkinnedPipeline: GPURenderPipeline | null = null;
  meshSkinnedPipeline: GPURenderPipeline | null;
  jointBuffer: GPUBuffer | null;
  jointCapacity: number;
  jointData: Float32Array;
  sunShadowTexture: GPUTexture | null;
  spotShadowTexture: GPUTexture | null;
  pointShadowTexture: GPUTexture | null;
  pointShadowFaces: GPUTextureView[];
  pointShadowCache: ({ key: string; hashes: Int32Array; strength: number } | null | undefined)[];
  bundles: Map<string, BundleEntry>;
  bundleSignature: unknown[];
  /** Why the passes without a bundle lost theirs. */
  #droppedBundles = new Map<string, RecordReason>();
  sunShadowLayers: GPUTextureView[];
  spotShadowLayers: GPUTextureView[];
  shadowPassUniforms: GPUBuffer[];
  shadowPassGroups: GPUBindGroup[];
  shadowPassLayout: GPUBindGroupLayout | null;
  lightingBindGroupLayout: GPUBindGroupLayout | null;
  shadowSampler: GPUSampler | null;
  shadowQuality: keyof typeof SHADOW_QUALITY;
  /** A debug scale on every level-of-detail switch distance: 0.2 brings each to a fifth. */
  lodDistance = 1;
  /** The player's graphics toggles. */
  effects: { taa: boolean; ao: boolean; dof: boolean; motionBlur: boolean; autoExposure: boolean; bloom: boolean; film: boolean; msaa: boolean };
  jitteredViewProjection: Float32Array;
  frameCounter: number;
  lastFrameTime: number;
  frameDt: number;
  frameNow: number;
  startTime: number;
  cascadeScratch: { eye: { x: number; y: number; z: number }; view: Float32Array; projection: Float32Array; lightBasis: Float32Array };
  instanceBuffer: GPUBuffer | null;
  instanceCapacity: number;
  instanceData: Float32Array;
  batchCache: WeakMap<StaticBatch, { buffer: GPUBuffer; version: number; capacity: number }>;
  cullPipeline: GPUComputePipeline | null;
  cullSceneLayout: GPUBindGroupLayout | null;
  cullSceneBindGroup: GPUBindGroup | null;
  cullBindGroupLayout: GPUBindGroupLayout | null;
  cullBindGroup: GPUBindGroup | null;
  cullParams: GPUBuffer | null;
  cullData: Float32Array;
  clusterPipeline: GPUComputePipeline | null;
  clusterSceneLayout: GPUBindGroupLayout | null;
  clusterSceneBindGroup: GPUBindGroup | null;
  clusterBindGroupLayout: GPUBindGroupLayout | null;
  groupStartsBuffer: GPUBuffer | null;
  groupLodBuffer: GPUBuffer | null;
  groupStartsCapacity: number;
  argsBuffer: GPUBuffer | null;
  argsCapacity: number;
  argsTemplate: Uint32Array = new Uint32Array(0);
  remapBuffer: GPUBuffer | null;
  remapCapacity: number;
  staging: StagingSlot[];
  geometryCache: WeakMap<Geometry3D, GpuGeometry>;
  materialUniforms: WeakMap<Material3D, GPUBuffer>;
  morphBuffers: WeakMap<Geometry3D, GPUBuffer[]>;
  currentTexture: GPUTexture | null;
  morphBindGroupLayout: GPUBindGroupLayout | null = null;
  emptyMorphGroup: GPUBindGroup | null = null;
  particleLayout: GPUBindGroupLayout | null = null;
  particleUniform: GPUBuffer | null = null;
  particleData: Float32Array = new Float32Array(0);
  particleBindGroup: GPUBindGroup | null = null;
  particlePipeline: GPURenderPipeline | null = null;
  /** The block format KTX2 textures transcode to on this GPU; `modelLoader` hands it to its workers. */
  transcodeTarget: ReturnType<typeof bestTranscodeTarget> | null = null;
  environmentImage: DecodedImage | null = null;
  environmentTexture: GPUTexture | null = null;
  morphBuffer: GPUBuffer | null = null;
  morphCapacity = 0;
  morphData: Float32Array = new Float32Array(0);
  whiteColorBuffer: GPUBuffer | null = null;
  whiteColorCapacity = 0;
  statsPending: Promise<void> | undefined;

  constructor() {
    super();
    /** Tells the engine this renderer draws a 3D world. */
    this.dimensions = 3;
    this.canvas = null;
    this.device = null;
    this.context = null;
    this.format = null;
    /** The HUD's canvas, laid over `canvas`. */
    this.overlayCanvas = null;
    /** The 2D backend drawing the HUD onto `overlayCanvas`. */
    this.uiBackend = null;

    this.frameUniform = null;
    this.frameData = new Float32Array(FRAME_UNIFORM_FLOATS);
    this.sceneBindGroupLayout = null;
    /** Group 1 of the mesh pass: the shadow map and the environment. */
    this.lightingBindGroup = null;
    /** @type {Environment|null} */
    this.environment = null;
    /** @type {PostPipelines|null} The pipelines every view's post stack shares. */
    this.postPipelines = null;
    /**
     * The views of the world this renderer draws each frame. `views[0]` is
     * the game's own canvas, made at `init` and driven by `frame.camera`;
     * the rest come from `createView` — an editor's side viewports — each
     * with a camera of its own. Everything camera-dependent lives on the
     * view record: its canvas context, its MSAA and depth targets, its
     * post stack (TAA history, adapted exposure), its light-cluster grid
     * and the bind groups that read it, and its previous view-projection.
     * See `render` for how one frame serves them all.
     */
    this.views = [];
    this.lightBuffer = null;
    this.lightData = new Float32Array(MAX_LIGHTS * LIGHT_FLOATS);
    this.materialBindGroupLayout = null;
    /** @type {TextureCache3D|null} */
    this.textures = null;
    /** @type {WeakMap<object, GPUBindGroup>} material -> its bind group; `defaultMaterial` for none. */
    this.materialCache = new WeakMap();
    this.defaultMaterial = null;
    this.skyPipeline = null;
    this.shadowPipeline = null;
    /** Mesh pipelines by [skinned][doubleSided]. */
    this.meshPipelines = null;
    /** The same two, reading joints and weights and skinning on the GPU. */
    this.shadowSkinnedPipeline = null;
    this.meshSkinnedPipeline = null;
    this.jointBuffer = null;
    this.jointCapacity = 0;
    this.jointData = new Float32Array(0);

    /** Shadow maps: a depth array for the sun's cascades and one for the spots. */
    this.sunShadowTexture = null;
    this.spotShadowTexture = null;
    this.pointShadowTexture = null;
    this.pointShadowFaces = [];
    /** Per cube slot, what it holds: the light's key and its casters' hash. */
    this.pointShadowCache = [];
    /**
     * Recorded draws, by pass: a render bundle per pass index, replayed
     * while the frame's groups are the ones it was recorded over. See
     * `#drawGroupsBundled`.
     * @type {Map<string, {bundle: GPURenderBundle, binds: object[], draws: number, changes: number}>}
     */
    this.bundles = new Map();
    /** What the bundles were recorded over: see `#layoutSignature`. */
    this.bundleSignature = [];
    this.sunShadowLayers = [];
    this.spotShadowLayers = [];
    /** One 64-byte uniform and bind group per shadow pass, holding its light matrix. */
    this.shadowPassUniforms = [];
    this.shadowPassGroups = [];
    this.shadowPassLayout = null;
    this.lightingBindGroupLayout = null;
    this.shadowSampler = null;
    this.shadowQuality = 'medium';
    /** Which post stages run; the frame's `post` block holds their strengths. */
    this.effects = { taa: true, ao: true, dof: true, motionBlur: true, autoExposure: true, bloom: true, film: true, msaa: true };
    this.jitteredViewProjection = mat4.create();
    this.frameCounter = 0;
    this.lastFrameTime = 0;
    /** This frame's wall-clock step, computed once in `render` and read by every view's uniform. */
    this.frameDt = 1 / 60;
    this.frameNow = 0;
    this.startTime = typeof performance !== 'undefined' ? performance.now() : 0;
    this.cascadeScratch = { eye: { x: 0, y: 0, z: 0 }, view: mat4.create(), projection: mat4.create(), lightBasis: mat4.create() };

    /** One instance buffer for the whole frame, grown when a frame outgrows it. */
    this.instanceBuffer = null;
    this.instanceCapacity = 0;
    this.instanceData = new Float32Array(0);
    /** @type {WeakMap<object, {buffer: GPUBuffer, version: number, capacity: number}>} StaticBatch -> its resident copy */
    this.batchCache = new WeakMap();
    /** The cull pass: its pipeline, parameters and outputs. */
    this.cullPipeline = null;
    this.cullSceneLayout = null;
    this.cullSceneBindGroup = null;
    this.cullBindGroupLayout = null;
    this.cullBindGroup = null;
    this.cullParams = null;
    this.cullData = new Float32Array(CULL_FADE + 4);
    /** The light cluster pass: its pipeline; each view owns the grid it fills. */
    this.clusterPipeline = null;
    this.clusterSceneLayout = null;
    this.clusterSceneBindGroup = null;
    this.clusterBindGroupLayout = null;
    this.groupStartsBuffer = null;
    this.groupLodBuffer = null;
    this.groupStartsCapacity = 0;
    /** Indirect draw arguments, one record per pass and group; the cull writes the instance counts. */
    this.argsBuffer = null;
    this.argsCapacity = 0;
    /** The cull's output: instance indices per pass, in the groups' slots. */
    this.remapBuffer = null;
    this.remapCapacity = 0;
    /** Staging buffers the statistics read back through; a few, so a frame never waits on a map. */
    this.staging = [];
    Object.assign(this.stats, { instances: 0, drawn: null, casters: null, triangles: null, casterTriangles: null });
    /** @type {WeakMap<object, {positions: GPUBuffer, normals: GPUBuffer, uvs: GPUBuffer, index: GPUBuffer, count: number, format: GPUIndexFormat}>} */
    this.geometryCache = new WeakMap();
    /**
     * The buffers a bind group holds but does not expose. A bind group
     * cannot be asked what is inside it, and `unloadModel` has to destroy
     * them, so they are noted here as they are made.
     * @type {WeakMap<object, GPUBuffer>} material -> its uniform
     */
    this.materialUniforms = new WeakMap();
    /** @type {WeakMap<object, GPUBuffer[]>} geometry -> its morph buffers */
    this.morphBuffers = new WeakMap();

    /** The primary canvas's texture of the frame being drawn; valid until the task ends. */
    this.currentTexture = null;
  }

  /** The primary view's post stack; tests and the error recovery reach it here. */
  get post() {
    return this.views[0]?.post ?? null;
  }

  /** Fullscreen takes the canvas's parent, so the HUD overlay comes along. */
  get fullscreenElement() {
    return this.canvas?.parentElement ?? this.canvas;
  }

  // === Lifecycle ===

  override init(element: HTMLCanvasElement, options: RendererInitOptions = {}): boolean {
    this.canvas = element;
    this.device = webgpuDevice();
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context = this.#configureCanvas(element);

    if (options.worldFilter) super.setWorldFilter(options.worldFilter);
    if (options.textureFilter) super.setTextureFilter(options.textureFilter);
    const viewport = options.viewport || identityViewport(
      options.width || this.viewport.viewWidth,
      options.height || this.viewport.viewHeight
    );

    this.#createOverlay(element, options, viewport);
    this.#createResources();
    // The primary view: the game's canvas, drawn with `frame.camera`.
    this.views.push(this.#makeView(element, this.context, null));
    this.setViewport(viewport);
    return true;
  }

  /** A canvas configured onto this renderer's device and format. */
  #configureCanvas(element: HTMLCanvasElement): GPUCanvasContext {
    const context = element.getContext('webgpu') as GPUCanvasContext | null;
    if (!context) throw new Error('WebGPURenderer: the canvas has no WebGPU context (is another context already on it?)');
    // COPY_SRC is for `readPixels`; it costs nothing when unused.
    context.configure({
      device: this.device!, format: this.format!, alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    return context;
  }

  /** A view record over a configured canvas; `camera: null` means `frame.camera`. */
  #makeView(canvas: HTMLCanvasElement, context: GPUCanvasContext, camera: RenderCamera | null): View3D {
    const device = this.device!;
    const view: View3D = {
      canvas, context, camera,
      post: new PostPass(this.postPipelines!),
      colorTextures: [], colorViews: [], depthTexture: null,
      // One u32 per cluster, and CLUSTER_CAPACITY light indices per
      // cluster. Per view: the grid is the camera's frustum, diced.
      clusterCountBuffer: this.memory.buffer(device, 'buffers', {
        label: 'cluster counts', size: CLUSTER_COUNT * 4, usage: GPUBufferUsage.STORAGE
      }),
      clusterIndexBuffer: this.memory.buffer(device, 'buffers', {
        label: 'cluster light indices', size: CLUSTER_COUNT * CLUSTER_CAPACITY * 4, usage: GPUBufferUsage.STORAGE
      }),
      sceneBindGroup: null, clusterBindGroup: null,
      previousViewProjection: mat4.create(), previousValid: false,
      currentTexture: null,
      worldWidth: 0, worldHeight: 0,
      /** The content rectangle the composite writes; null fills the canvas. */
      rect: null
    };
    this.#viewBindGroups(view);
    return view;
  }

  /**
   * A second live view of the world: `canvas` gets this frame's scene from
   * `camera`'s point of view, with a post stack, light clusters and
   * temporal history of its own. The heavy half of the frame — scene
   * assembly, the cull, the shadow maps — is shared with every other view;
   * see `render`. The camera is the caller's to move and to size
   * (`camera.resize`) when the canvas changes; after changing the canvas's
   * backing size, call `resizeView`.
   *
   * `camera` is a `Camera3D`; the returned view handle is for
   * `resizeView` and `removeView`.
   */
  createView(canvas: HTMLCanvasElement, camera: Camera3DLike | RenderCamera): View3D {
    if (this.views.length >= MAX_VIEWS) {
      throw new Error(`WebGPURenderer: at most ${MAX_VIEWS} views (the cull tests every view in one dispatch)`);
    }
    const view = this.#makeView(canvas, this.#configureCanvas(canvas), camera);
    this.views.push(view);
    this.resizeView(view);
    return view;
  }

  /** Size a view's targets to its canvas's backing store. The primary view follows `setViewport` instead. */
  resizeView(view: View3D): void {
    this.#resizeView(view, Math.max(1, view.canvas.width), Math.max(1, view.canvas.height));
  }

  /** Drop a view made by `createView` and everything it holds. */
  removeView(view: View3D): void {
    const index = this.views.indexOf(view);
    if (index <= 0) return;
    this.views.splice(index, 1);
    for (const t of view.colorTextures) t.destroy();
    view.depthTexture?.destroy();
    view.post.destroy();
    view.clusterCountBuffer.destroy();
    view.clusterIndexBuffer.destroy();
    view.context.unconfigure();
  }

  #createOverlay(element: HTMLCanvasElement, options: RendererInitOptions, viewport: Viewport) {
    const overlay = document.createElement('canvas');
    overlay.className = 'm2d-ui-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.position = 'absolute';
    overlay.style.pointerEvents = 'none';
    element.insertAdjacentElement?.('afterend', overlay);
    this.overlayCanvas = overlay;
    this.#placeOverlay();

    this.uiBackend = new WebGLRenderer();
    this.memory.include(this.uiBackend.memory);
    this.attachProfiler(this.profiler);
    this.uiBackend.gpuAskers = this.gpuAskers;
    this.uiBackend.init(overlay, { ...options, viewport });
  }

  /**
   * Lay the overlay exactly over the world canvas. Offsets are relative to
   * the offset parent, which is the containing block of an absolutely
   * positioned sibling in every layout but one: a canvas placed directly in
   * an unpositioned body, where the body's margin is the difference. Games
   * that hit it position the canvas's parent, as they would for any overlay.
   */
  #placeOverlay() {
    const canvas = this.canvas!;
    const style = this.overlayCanvas!.style;
    style.left = `${canvas.offsetLeft}px`;
    style.top = `${canvas.offsetTop}px`;
    style.width = canvas.style.width || `${canvas.clientWidth}px`;
    style.height = canvas.style.height || `${canvas.clientHeight}px`;
  }

  #createResources() {
    const device = this.device!;
    this.frameUniform = this.memory.buffer(device, 'buffers', {
      label: 'frame',
      size: FRAME_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.lightBuffer = this.memory.buffer(device, 'buffers', {
      label: 'lights',
      size: MAX_LIGHTS * LIGHT_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.sceneBindGroupLayout = device.createBindGroupLayout({
      label: 'scene',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 9, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }
      ]
    });
    // Morph deltas bind per geometry (group 3 on the mesh and shadow
    // pipelines); a geometry without targets binds the empty group.
    this.morphBindGroupLayout = device.createBindGroupLayout({
      label: 'morph',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }
      ]
    });
    // The clustering writes what the scene group holds read-only, so like
    // the cull it reads the frame and the lights through a group of its own.
    this.clusterSceneLayout = device.createBindGroupLayout({
      label: 'cluster scene',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }
      ]
    });
    this.clusterBindGroupLayout = device.createBindGroupLayout({
      label: 'cluster',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
      ]
    });
    this.clusterPipeline = device.createComputePipeline({
      label: 'light clusters',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.clusterSceneLayout, this.clusterBindGroupLayout] }),
      compute: { module: device.createShaderModule({ code: LIGHT_CLUSTER_SHADER, label: 'light clusters' }), entryPoint: 'main' }
    });
    // The cull reads the instances through a group of its own: the scene
    // group also holds the remap list, which the cull writes, and one pass
    // may not bind a buffer both ways.
    this.cullSceneLayout = device.createBindGroupLayout({
      label: 'cull scene',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }
      ]
    });
    this.cullBindGroupLayout = device.createBindGroupLayout({
      label: 'cull',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
      ]
    });
    this.cullParams = this.memory.buffer(device, 'buffers', {
      label: 'cull params', size: this.cullData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.cullPipeline = device.createComputePipeline({
      label: 'cull',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.cullSceneLayout, this.cullBindGroupLayout] }),
      compute: { module: device.createShaderModule({ code: CULL_SHADER, label: 'cull' }), entryPoint: 'main' }
    });
    if (!device.features.has('indirect-first-instance')) {
      throw new Error('M2D: the WebGPU adapter lacks indirect-first-instance, which the 3D renderer draws with');
    }
    this.#ensureFadeBuffer(256);
    this.#ensureRemapBuffer(256);
    this.#ensureGroupBuffers(1, 16);
    this.#ensureJointBuffer(64);
    this.#ensureMorphBuffer(16);
    const emptyDeltas = this.memory.buffer(device, 'geometry', { label: 'no morphs', size: 16, usage: GPUBufferUsage.STORAGE });
    const emptyInfo = this.memory.buffer(device, 'buffers', { label: 'no morph info', size: 16, usage: GPUBufferUsage.UNIFORM });
    this.emptyMorphGroup = device.createBindGroup({
      layout: this.morphBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: emptyDeltas } },
        { binding: 1, resource: { buffer: emptyInfo } }
      ]
    });
    this.lightingBindGroupLayout = device.createBindGroupLayout({
      label: 'lighting',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: 'cube-array' } }
      ]
    });
    const lightingBindGroupLayout = this.lightingBindGroupLayout;
    this.shadowPassLayout = device.createBindGroupLayout({
      label: 'shadow pass',
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }]
    });
    for (let i = 0; i < MAX_CASCADES + MAX_SPOT_SHADOWS + MAX_POINT_SHADOWS * 6; i++) {
      const buffer = this.memory.buffer(device, 'buffers', { label: `shadow pass ${i}`, size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.shadowPassUniforms.push(buffer);
      this.shadowPassGroups.push(device.createBindGroup({
        layout: this.shadowPassLayout!, entries: [{ binding: 0, resource: { buffer } }]
      }));
    }
    this.shadowSampler = device.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
    this.environment = new Environment(device, this.sceneBindGroupLayout, this.#sources);
    this.postPipelines = new PostPipelines(device, this.sceneBindGroupLayout, this.format!, this.#sources);
    this.materialBindGroupLayout = device.createBindGroupLayout({
      label: 'material',
      entries: [
        // The vertex stage reads it too: how the wind moves the surface.
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } }
      ]
    });
    this.textures = new TextureCache3D(device, this.#sources);
    this.defaultMaterial = this.#materialBindGroup(null);

    // KTX2 textures in a model transcode to the best compressed format
    // this device has; the transcoder wasm loads on the first one seen.
    /** The block format KTX2 textures transcode to on this GPU; `modelLoader` hands it to its workers. */
    this.transcodeTarget = bestTranscodeTarget(device);
    setKTX2Decoder(async (bytes) =>
      transcodeKTX2(await initBasis(), bytes, this.transcodeTarget!));

    this.#createShadowMaps();

    // Positions, normals, texture coordinates, tangents; a skinned mesh
    // adds joints and weights. The shadow pass reads no tangents, so its
    // skin buffers sit one slot earlier.
    const vertexBuffers: GPUVertexBufferLayout[] = [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
      { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
      { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }] },
      { arrayStride: 16, attributes: [{ shaderLocation: 3, offset: 0, format: 'float32x4' }] },
      // Vertex colours as bytes; a geometry without any binds a shared
      // white buffer, so there is no colourless pipeline variant.
      { arrayStride: 4, attributes: [{ shaderLocation: 6, offset: 0, format: 'unorm8x4' }] }
    ];
    const skinBuffers = (first: number): GPUVertexBufferLayout[] => [
      { arrayStride: 8, attributes: [{ shaderLocation: first, offset: 0, format: 'uint16x4' }] },
      { arrayStride: 16, attributes: [{ shaderLocation: first + 1, offset: 0, format: 'float32x4' }] }
    ];
    const sceneLayout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneBindGroupLayout] });
    const shadowLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.sceneBindGroupLayout, this.shadowPassLayout, this.materialBindGroupLayout, this.morphBindGroupLayout]
    });

    const sky = device.createShaderModule({ code: SKY_SHADER, label: 'sky' });

    const shadowPipeline = (code: string, label: string, buffers: GPUVertexBufferLayout[], cutout = false) => {
      const module = device.createShaderModule({ code, label });
      return device.createRenderPipeline({
        label,
        layout: shadowLayout,
        vertex: { module, entryPoint: 'vs', buffers },
        // Only a cut-out edge needs a fragment stage; without one the depth is tested early.
        ...(cutout ? { fragment: { module, entryPoint: 'fs', targets: [] } } : {}),
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: {
          format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less',
          depthBias: 2, depthBiasSlopeScale: 2
        }
      });
    };
    this.shadowPipeline = shadowPipeline(SHADOW_SHADER, 'shadow', vertexBuffers.slice(0, 3));
    this.shadowSkinnedPipeline = shadowPipeline(SHADOW_SKINNED_SHADER, 'shadow skinned', [...vertexBuffers.slice(0, 3), ...skinBuffers(3)]);
    this.shadowCutoutPipelines = [
      shadowPipeline(SHADOW_SHADER, 'shadow cut-out', vertexBuffers.slice(0, 3), true),
      shadowPipeline(SHADOW_SKINNED_SHADER, 'shadow skinned cut-out', [...vertexBuffers.slice(0, 3), ...skinBuffers(3)], true)
    ];

    const meshLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.sceneBindGroupLayout, lightingBindGroupLayout, this.materialBindGroupLayout, this.morphBindGroupLayout]
    });
    const describeMesh = (code: string, label: string, buffers: GPUVertexBufferLayout[], cullMode: GPUCullMode, transparent = false): GPURenderPipelineDescriptor => {
      const module = device.createShaderModule({ code, label });
      return {
        label,
        layout: meshLayout,
        vertex: { module, entryPoint: 'vs', buffers },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: transparent ? TRANSPARENT_TARGETS : this.#mainTargets()
        },
        primitive: { topology: 'triangle-list', cullMode },
        multisample: { count: this.#mainPass.samples },
        // A transparent surface tests against the opaque depth but does
        // not write it: two panes must both show, and whichever draws
        // second must not be rejected by the first.
        depthStencil: { format: 'depth24plus', depthWriteEnabled: !transparent, depthCompare: 'less' }
      };
    };
    /**
     * Every mesh pipeline, from shaders without the features in `off`. The
     * default is built at once; a variant compiles in the background.
     */
    const meshPipelines = <P>(off: readonly string[], create: (descriptor: GPURenderPipelineDescriptor) => P) => {
      const suffix = off.length ? ` without ${off.join(', ')}` : '';
      // Only a cut-out keeps the alpha test, and only the draws that may fade
      // keep the dither: a shader that may discard has its depth tested late.
      const [plain, skinned] = [MESH_SHADER, MESH_SKINNED_SHADER].map((code) => withoutFeatures(code, [...off, 'alpha_test', 'dither']));
      const [plainFade, skinnedFade] = [MESH_SHADER, MESH_SKINNED_SHADER].map((code) => withoutFeatures(code, [...off, 'alpha_test']));
      const [plainCut, skinnedCut] = [MESH_SHADER, MESH_SKINNED_SHADER].map((code) => withoutFeatures(code, off));
      const mesh = (code: string, label: string, buffers: GPUVertexBufferLayout[], cullMode: GPUCullMode, transparent = false) =>
        create(describeMesh(code, `${label}${suffix}`, buffers, cullMode, transparent));
      const skinnedBuffers = [...vertexBuffers, ...skinBuffers(4)];
      // Indexed by skinned (0/1) then double-sided (0/1).
      const meshSet = (kind: '' | ' fading' | ' blend' | ' cut-out', [flat, skin]: string[]) => [
        [mesh(flat!, `mesh${kind}`, vertexBuffers, 'back', kind === ' blend'),
          mesh(flat!, `mesh two-sided${kind}`, vertexBuffers, 'none', kind === ' blend')],
        [mesh(skin!, `mesh skinned${kind}`, skinnedBuffers, 'back', kind === ' blend'),
          mesh(skin!, `mesh skinned two-sided${kind}`, skinnedBuffers, 'none', kind === ' blend')]
      ];
      return {
        opaque: meshSet('', [plain!, skinned!]),
        fading: meshSet(' fading', [plainFade!, skinnedFade!]),
        cutout: meshSet(' cut-out', [plainCut!, skinnedCut!]),
        transparent: meshSet(' blend', [plainFade!, skinnedFade!]),
        // A two-sided blended surface draws its back faces, then its front
        // faces: in one draw with culling off they blend in triangle order, and
        // a sphere's rings put the far side over the near one on some rows and
        // under it on others, which reads as horizontal bands.
        back: [mesh(plainFade!, 'mesh blend back faces', vertexBuffers, 'front', true), mesh(skinnedFade!, 'mesh skinned blend back faces', skinnedBuffers, 'front', true)]
      };
    };
    const createMeshPipelines = () => {
      const base = meshPipelines([], (descriptor) => device.createRenderPipeline(descriptor));
      this.#meshVariants = new PipelineVariants<MeshPipelineSet>(base, async (off) => {
        const pending = meshPipelines(off, (descriptor) => device.createRenderPipelineAsync(descriptor));
        const all = (list: Array<Promise<GPURenderPipeline>>) => Promise.all(list);
        return {
          opaque: await Promise.all(pending.opaque.map(all)),
          fading: await Promise.all(pending.fading.map(all)),
          cutout: await Promise.all(pending.cutout.map(all)),
          transparent: await Promise.all(pending.transparent.map(all)),
          back: await all(pending.back)
        };
      });
      this.#useMeshPipelines(base);
    };

    // Particle fields: one uniform of every field the frame draws, read by
    // the vertex stage, which makes each particle from its index.
    this.particleLayout = device.createBindGroupLayout({
      label: 'particles',
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }]
    });
    this.particleUniform = this.memory.buffer(device, 'buffers', {
      label: 'particles', size: 16 + MAX_PARTICLE_FIELDS * 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.particleData = new Float32Array(4 + MAX_PARTICLE_FIELDS * 16);
    this.particleBindGroup = device.createBindGroup({ layout: this.particleLayout!, entries: [{ binding: 0, resource: { buffer: this.particleUniform! } }] });
    const particles = device.createShaderModule({ code: PARTICLE_SHADER, label: 'particles' });
    const particleLayout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneBindGroupLayout, this.particleLayout] });

    // Everything drawn in the main pass depends on its sample count and targets.
    this.#buildMainPipelines = () => {
      const samples = this.#mainPass.samples;
      this.skyPipeline = device.createRenderPipeline({
        label: 'sky',
        layout: sceneLayout,
        vertex: { module: sky, entryPoint: 'vs' },
        fragment: { module: sky, entryPoint: 'fs', targets: this.#mainTargets() },
        primitive: { topology: 'triangle-list' },
        multisample: { count: samples },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' }
      });
      createMeshPipelines();
      this.particlePipeline = device.createRenderPipeline({
        label: 'particles',
        layout: particleLayout,
        vertex: { module: particles, entryPoint: 'vs' },
        fragment: { module: particles, entryPoint: 'fs', targets: TRANSPARENT_TARGETS },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        multisample: { count: samples },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' }
      });
      this.#mainBundle = mainBundle(samples);
    };
    this.#buildMainPipelines();

    this.#ensureInstanceBuffer(256);
  }

  /**
   * The shadow maps at the current quality, and the lighting bind group that
   * reads them. Rebuilt when the quality changes.
   */
  #createShadowMaps() {
    const device = this.device!;
    const q = SHADOW_QUALITY[this.shadowQuality];
    this.sunShadowTexture?.destroy();
    this.spotShadowTexture?.destroy();
    this.pointShadowTexture?.destroy();
    const array = (size: number, layers: number, label: string) => this.memory.texture(device, 'render targets', {
      label, size: { width: size, height: size, depthOrArrayLayers: layers }, format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    // Arrays always have their full layer count, so the bind group layout
    // holds whatever the quality; unused layers are never drawn or read.
    this.sunShadowTexture = array(q.sunSize, MAX_CASCADES, 'sun shadow maps');
    this.spotShadowTexture = array(q.spotSize, MAX_SPOT_SHADOWS, 'spot shadow maps');
    // A cube array is six layers per cube, in +x -x +y -y +z -z order.
    this.pointShadowTexture = this.memory.texture(device, 'render targets', {
      label: 'point shadow cubes', size: { width: q.pointSize, height: q.pointSize, depthOrArrayLayers: MAX_POINT_SHADOWS * 6 },
      format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      // A layered texture is assumed to be bound as a 2d-array unless it
      // says otherwise, and the cube view has to agree with the binding.
      textureBindingViewDimension: 'cube-array'
    });
    const layers = (texture: GPUTexture, count: number) => Array.from({ length: count }, (_, i) =>
      texture.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 }));
    this.sunShadowLayers = layers(this.sunShadowTexture, MAX_CASCADES);
    this.spotShadowLayers = layers(this.spotShadowTexture, MAX_SPOT_SHADOWS);
    this.pointShadowFaces = layers(this.pointShadowTexture, MAX_POINT_SHADOWS * 6);
    this.pointShadowCache = [];
    this.lightingBindGroup = device.createBindGroup({
      layout: this.lightingBindGroupLayout!,
      entries: [
        { binding: 0, resource: this.sunShadowTexture.createView({ dimension: '2d-array' }) },
        { binding: 1, resource: this.shadowSampler! },
        { binding: 2, resource: this.environment!.irradianceView },
        { binding: 3, resource: this.environment!.prefilteredView },
        { binding: 4, resource: this.environment!.lutView },
        { binding: 5, resource: this.environment!.sampler },
        { binding: 6, resource: this.spotShadowTexture.createView({ dimension: '2d-array' }) },
        { binding: 7, resource: this.pointShadowTexture.createView({ dimension: 'cube-array' }) }
      ]
    });
  }

  /**
   * Shadow quality: `off`, `low`, `medium` or `high`; see `SHADOW_QUALITY`.
   * The `r_shadows` cvar sets it.
   */
  setShadowQuality(quality: keyof typeof SHADOW_QUALITY): void {
    if (!(quality in SHADOW_QUALITY) || quality === this.shadowQuality) return;
    this.shadowQuality = quality;
    if (this.device) this.#createShadowMaps();
  }

  override setViewport(viewport: Viewport): void {
    this.viewport = viewport;
    if (!this.device) return;
    const { backingWidth, backingHeight, worldWidth, worldHeight } = viewport;
    this.canvas!.width = backingWidth;
    this.canvas!.height = backingHeight;
    // The world renders at the resolution setting and is presented into the
    // content rectangle, as the 2D backends do; see viewport.js.
    const primary = this.views[0]!;
    this.#resizeView(primary, worldWidth, worldHeight);
    primary.rect = [viewport.contentX, viewport.contentY, viewport.contentWidth, viewport.contentHeight];
    if (this.overlayCanvas) this.#placeOverlay();
    this.uiBackend?.setViewport(viewport);
  }

  /** (Re)create one view's render targets and post stack for a world size. */
  #resizeView(view: View3D, width: number, height: number) {
    for (const t of view.colorTextures) t.destroy();
    view.depthTexture?.destroy();
    const size = { width, height };
    const { samples } = this.#mainPass;
    // Multisampled, the pass draws into targets of its own and resolves them
    // into the post stack's; one sample a pixel, it draws into those directly.
    view.colorTextures = samples > 1 ? MAIN_TARGETS.map(({ label, format }) => this.memory.texture(this.device!, 'render targets', {
      label: `${label} (msaa)`, size, sampleCount: samples, format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    })) : [];
    view.colorViews = view.colorTextures.map((t) => t.createView());
    view.post.resize(width, height);
    view.depthTexture = this.memory.texture(this.device!, 'render targets', {
      label: samples > 1 ? 'depth (msaa)' : 'depth', size, sampleCount: samples, format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    view.worldWidth = width;
    view.worldHeight = height;
  }

  override setWorldFilter(filter: Filter): void {
    super.setWorldFilter(filter);
    this.uiBackend?.setWorldFilter(filter);
  }

  override setTextureFilter(filter: Filter): void {
    super.setTextureFilter(filter);
    this.uiBackend?.setTextureFilter(filter);
  }

  override destroy() {
    this.uiBackend?.destroy();
    this.overlayCanvas?.remove?.();
    for (const view of this.views) {
      for (const t of view.colorTextures) t.destroy();
      view.depthTexture?.destroy();
      view.post.destroy();
      view.clusterCountBuffer.destroy();
      view.clusterIndexBuffer.destroy();
      if (view !== this.views[0]) view.context.unconfigure();
    }
    this.views = [];
    for (const texture of [this.sunShadowTexture, this.spotShadowTexture, this.pointShadowTexture]) texture?.destroy();
    for (const buffer of this.shadowPassUniforms) buffer.destroy();
    this.shadowPassUniforms = [];
    this.shadowPassGroups = [];
    this.textures?.destroy();
    this.textures = null;
    this.environment?.destroy();
    this.postPipelines?.destroy();
    this.lightBuffer?.destroy();
    this.environment = this.postPipelines = this.lightBuffer = null;
    this.clusterSceneBindGroup = null;
    this.materialCache = new WeakMap();
    this.defaultMaterial = null;
    this.frameUniform?.destroy();
    this.instanceBuffer?.destroy();
    this.jointBuffer?.destroy();
    this.jointBuffer = null;
    this.jointCapacity = 0;
    for (const buffer of [this.cullParams, this.groupStartsBuffer, this.groupLodBuffer, this.argsBuffer, this.remapBuffer, this.particleUniform, this.#fadeState.buffer]) buffer?.destroy();
    this.#fadeState = { buffer: null, capacity: 0, key: new Uint32Array(0), clear: 0 };
    for (const slot of this.staging) slot.buffer?.destroy();
    this.staging = [];
    this.#sources.gpu.release();
    this.cullParams = this.groupStartsBuffer = this.groupLodBuffer = this.argsBuffer = this.remapBuffer = this.cullBindGroup = null;
    this.groupStartsCapacity = this.argsCapacity = this.remapCapacity = 0;
    this.batchCache = new WeakMap();
    this.context?.unconfigure();
    this.uiBackend = null;
    this.overlayCanvas = null;
    this.sunShadowTexture = this.spotShadowTexture = this.lightingBindGroup = null;
    this.pointShadowTexture = null;
    this.pointShadowFaces = [];
    this.frameUniform = this.instanceBuffer = null;
    this.whiteColorBuffer?.destroy();
    this.whiteColorBuffer = null;
    this.whiteColorCapacity = 0;
    this.morphBuffer?.destroy();
    this.morphBuffer = null;
    this.morphCapacity = 0;
    this.emptyMorphGroup = null;
    this.instanceCapacity = 0;
    this.skyPipeline = this.shadowPipeline = this.meshPipelines = this.fadingPipelines = this.cutoutPipelines = null;
    this.shadowCutoutPipelines = null;
    this.geometryCache = new WeakMap();
    // The caches above were dropped, not emptied; what they held goes here.
    this.memory.destroyMade();
    this.context = null;
    this.device = null;
    this.canvas = null;
  }


  override attachProfiler(profiler: Profiler): void {
    super.attachProfiler(profiler);
    this.#sources.attach(profiler);
    this.uiBackend?.attachProfiler(profiler);
    // Last, so the gauges count the UI's context too and not only it.
    this.memory.attach(profiler);
  }

  // === GPU timing ===

  override get gpuClock(): string { return 'webgpu'; }

  override get switches(): readonly RenderSwitch[] { return this.#switches; }

  /** Resolves once every frame drawn obeys the switches: a shader without a feature compiles first. */
  override whenSwitched(): Promise<void> {
    this.#reshapeMainPass();
    const off = this.#featuresOff();
    return Promise.all([this.#meshVariants?.ready(meshFeatures(off)), this.postPipelines?.featuresReady(off)]).then(() => {});
  }

  /** Mesh pipelines compiled so far, the default included: one set per combination of shader switches used. */
  get meshVariantsCompiled(): number {
    return this.#meshVariants?.compiled ?? 0;
  }

  #featuresOff(): string[] {
    const off = this.#shaderSwitches.filter((each) => !each.on).map((each) => featureName(each.name));
    // Fog reads the depth in the normal and depth target.
    if (!this.#switch.normalDepth.on && !off.includes('fog')) off.push('fog');
    return off;
  }

  /** The main pass's colour targets with a write mask: none for a target a switch took away. */
  #mainTargets(): GPUColorTargetState[] {
    const written = this.#targetsWritten(this.#mainPass);
    return MAIN_TARGETS.map(({ format }, i) => (written[i] ? { format } : { format, writeMask: 0 }));
  }

  /** Which of `MAIN_TARGETS` the main pass writes. */
  #targetsWritten({ normalDepth, velocity }: MainPassShape = this.#mainPass): boolean[] {
    return [true, true, normalDepth, velocity];
  }

  /**
   * Rebuild the main pass when a switch or the player's toggles changed its
   * sample count or targets: its pipelines, every view's targets and the
   * recorded draw lists. Velocity is written only while TAA or motion blur
   * reads it. The post stages that read a target it no longer writes are
   * left out too.
   */
  #reshapeMainPass(): void {
    const e = this.effects;
    const wanted: MainPassShape = {
      samples: this.#switch.msaa.on && e.msaa ? SAMPLES : 1,
      normalDepth: this.#switch.normalDepth.on,
      velocity: this.#switch.velocity.on && (e.taa || e.motionBlur)
    };
    const { normalDepth, velocity } = wanted;
    this.#effectsInUse = { ...e, ao: e.ao && normalDepth, dof: e.dof && normalDepth, taa: e.taa && velocity, motionBlur: e.motionBlur && velocity };
    if (sameShape(wanted, this.#mainPass) || !this.#buildMainPipelines) return;
    this.#mainPass = wanted;
    this.#buildMainPipelines();
    for (const view of this.views) {
      this.#resizeView(view, view.worldWidth, view.worldHeight);
      view.post.historyValid = false;
    }
    this.#dropBundles('targets changed');
  }

  /** The pipelines for the shader switches as they stand, each once it is compiled. */
  #useShaderFeatures(): void {
    const off = this.#featuresOff();
    if (this.#meshVariants) this.#useMeshPipelines(this.#meshVariants.pick(meshFeatures(off)));
    this.postPipelines?.useFeatures(off);
  }

  #useMeshPipelines({ opaque, fading, cutout, transparent, back }: MeshPipelineSet): void {
    this.meshPipelines = opaque;
    this.fadingPipelines = fading;
    this.cutoutPipelines = cutout;
    this.transparentPipelines = transparent;
    this.transparentBackPipelines = back;
  }

  override beginGpuFrame(frame: number): void {
    super.beginGpuFrame(frame);
    if (this.gpuTiming && this.device) this.#sources.gpu.begin(this.device);
    else this.#sources.gpu.release();
    this.uiBackend?.beginGpuFrame(frame);
  }

  override endGpuFrame(): void {
    if (this.gpuTiming) this.#reportWhenTimed(this.gpuFrame);
    this.uiBackend?.endGpuFrame();
  }

  async #reportWhenTimed(frame: number): Promise<void> {
    const times = await this.#sources.gpu.end();
    const destroyed = !this.device;
    if (!destroyed) this.reportGpuTimes(frame, times);
  }

  // === The frame ===

  /**
   * The engine calls this at the top of every frame. The 3D frame draws
   * its own sky, so there is nothing to clear here; it is where the HUD's
   * overlay is wiped to transparent for the UI pass that follows.
   */
  override clear() {
    this.uiBackend?.clear();
  }

  /** A fresh frame to fill; see `Frame3D`. */
  createFrame(): Frame3D {
    return new Frame3D();
  }

  /**
   * Draw one frame, once per view.
   *
   * The scene walk, uploads, cull and shadow maps are paid once. Each view
   * then gets a main pass and post stack in a submit of its own, since the
   * frame uniform is rewritten with its camera in between.
   *
   * A side view shares what is fitted to the primary camera: the shadow
   * maps, the level of detail and the light fade distances.
   */
  render(frame: Frame3D): void {
    super.beginFrame();
    this.#reshapeMainPass();
    this.#useShaderFeatures();
    if (!this.#switch.lights.on) {
      frame.lights = [];
      frame.lightInfo = [];
    }
    this.#advanceClock();
    const { profiler } = this;
    const zones = this.#sources;
    const device = this.device!;

    const shadows = profiler.measure(zones.planShadows, () => this.#planShadows(frame));
    profiler.measure(zones.upload, () => this.#uploadFrame(frame));
    const layout = profiler.measure(zones.layOutInstances, () => this.#layOutInstances(frame, shadows));

    device.pushErrorScope('validation');
    const { commands, stats } = profiler.measure(zones.encode, () => this.#encodeFrame(frame, shadows, layout));
    profiler.measure(zones.submit, () => device.queue.submit([commands]));
    for (let i = 1; i < this.views.length; i++) {
      const viewCommands = profiler.measure(zones.encode, () => (
        this.#sources.gpu.group('other views', () => this.#encodeSideView(frame, shadows, layout, i))
      ));
      profiler.measure(zones.submit, () => device.queue.submit([viewCommands]));
    }
    this.#healIfDiscarded(device);
    const done = device.queue.onSubmittedWorkDone().catch(() => {});
    this.framesDone = done;
    void done.then(() => { if (this.framesDone === done) this.framesDone = null; });

    if (stats) this.#readStats(stats);
    this.stats.primitives = this.stats.instances;
    this.#keepPreviousCameras(frame);
    this.frameCounter++;
  }

  /** One wall-clock step for the whole frame, so every view sees one dt. */
  #advanceClock(): void {
    const now = performance.now() - this.startTime;
    this.frameDt = this.lastFrameTime ? Math.min(0.1, (now - this.lastFrameTime) / 1000) : 1 / 60;
    this.frameNow = now;
    this.lastFrameTime = now;
  }

  #uploadFrame(frame: Frame3D): void {
    this.#useEnvironment(frame.environment?.image ?? null);
    this.#uploadLights(frame);
    this.#uploadJoints(frame);
    this.#uploadMorphs(frame);
  }

  #layOutInstances(frame: Frame3D, shadows: ShadowPlan): Layout {
    const layout = this.#assemble(frame, this.views.length + shadows.passes.length);
    this.#dropStaleBundles(layout);
    this.#writeCullParams(frame, shadows, layout);
    this.stats.instances = layout.total;
    return layout;
  }

  /** Bundles hold the buffers, bind groups and offsets of the groups they were recorded over. */
  #dropStaleBundles(layout: Layout): void {
    const signature = this.#layoutSignature(layout);
    const recorded = this.bundleSignature;
    if (signature.length === recorded.length && signature.every((v, i) => v === recorded[i])) return;
    this.#dropBundles('groups changed');
    this.bundleSignature = signature;
  }

  #dropBundles(reason: RecordReason): void {
    for (const key of this.bundles.keys()) this.#droppedBundles.set(key, reason);
    this.bundles.clear();
  }

  /** The shared work and the primary view. */
  #encodeFrame(frame: Frame3D, shadows: ShadowPlan, layout: Layout): { commands: GPUCommandBuffer; stats: StagingSlot | null } {
    const primary = this.views[0]!;
    this.#writeFrameUniform(frame, shadows, primary, frame.camera);
    const encoder = this.device!.createCommandEncoder({ label: 'frame' });
    for (const copy of layout.copies) {
      encoder.copyBufferToBuffer(copy.buffer, 0, this.instanceBuffer!, copy.offset * INSTANCE_BYTES, copy.count * INSTANCE_BYTES);
    }
    const environment = this.environment!;
    if ((this.#switch.rebakes.on || !environment.baked) && environment.update(encoder, frame, primary.sceneBindGroup!)) {
      this.stats.stateChanges++;
      this.profiler.count(this.#sources.environmentBakes);
    }
    this.#encodeCull(encoder, primary, layout);
    this.#encodeShadows(encoder, primary, shadows, layout);
    this.#renderView(encoder, frame, primary, frame.camera, 0, layout);
    this.currentTexture = primary.currentTexture;
    const stats = this.gpuTiming ? this.#stageStats(encoder, layout) : this.#forgetStats();
    return { commands: encoder.finish(), stats };
  }

  #encodeCull(encoder: GPUCommandEncoder, primary: View3D, layout: Layout): void {
    if (this.#fadeState.clear) {
      encoder.clearBuffer(this.#fadeState.buffer!, 0, this.#fadeState.clear);
      this.#fadeState.clear = 0;
    }
    const pass = encoder.beginComputePass({ label: 'cull', ...this.#sources.gpu.pass('cull') });
    pass.setPipeline(this.cullPipeline!);
    pass.setBindGroup(0, this.cullSceneBindGroup);
    pass.setBindGroup(1, this.cullBindGroup);
    pass.dispatchWorkgroups(Math.ceil(layout.total / 64));
    this.#dispatchClusters(pass, primary);
    pass.end();
  }

  /** Lights into the view's clusters. Every cluster writes its own count, so nothing is cleared first. */
  #dispatchClusters(pass: GPUComputePassEncoder, view: View3D): void {
    pass.setPipeline(this.clusterPipeline!);
    pass.setBindGroup(0, this.clusterSceneBindGroup);
    pass.setBindGroup(1, view.clusterBindGroup);
    pass.dispatchWorkgroups(Math.ceil(CLUSTER_COUNT / 64));
  }

  #encodeShadows(encoder: GPUCommandEncoder, primary: View3D, shadows: ShadowPlan, layout: Layout): void {
    shadows.passes.forEach(({ kind, view, matrix, reach, sphere }, i) => {
      this.profiler.count(this.#sources.shadowPasses[kind]);
      this.#write(this.shadowPassUniforms[i]!, 0, matrix);
      const pass = encoder.beginRenderPass({
        label: 'shadow',
        ...this.#sources.gpu.pass(`${kind} shadows`),
        colorAttachments: [],
        depthStencilAttachment: { view, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' }
      });
      this.#drawGroupsBundled(pass, layout, 'shadow', this.views.length + i, SHADOW_BUNDLE, [primary.sceneBindGroup!, this.shadowPassGroups[i]!], { reach, sphere });
      pass.end();
    });
  }

  /** Runs after the frame before it is submitted: the queue keeps writes and submits in order. */
  #encodeSideView(frame: Frame3D, shadows: ShadowPlan, layout: Layout, index: number): GPUCommandBuffer {
    const view = this.views[index]!;
    const camera = view.camera ?? frame.camera;
    this.#writeFrameUniform(frame, shadows, view, camera);
    const encoder = this.device!.createCommandEncoder({ label: 'view' });
    const clusters = encoder.beginComputePass({ label: 'view clusters', ...this.#sources.gpu.pass('cull') });
    this.#dispatchClusters(clusters, view);
    clusters.end();
    this.#renderView(encoder, frame, view, camera, index, layout);
    return encoder.finish();
  }

  /**
   * A submit that fails validation is discarded whole. Work done once (the
   * environment bake, a shadow cube) is then marked done over black textures,
   * so everything it could have carried is made again.
   */
  #healIfDiscarded(device: GPUDevice): void {
    device.popErrorScope().then((error) => {
      if (!error || this.device !== device) return;
      console.error(`M2D: a frame was discarded (${error.message}); re-baking what it carried`);
      this.environment?.invalidate();
      this.pointShadowCache = [];
      this.#dropBundles('frame discarded');
      for (const view of this.views) view.post.historyValid = false;
    }, () => {
      // A lost device rejects this too, and `device.lost` already reports it.
    });
  }

  /** Each view's unjittered camera, for the next frame's motion vectors. */
  #keepPreviousCameras(frame: Frame3D): void {
    this.views.forEach((view, i) => {
      const camera = (i === 0 ? null : view.camera) ?? frame.camera;
      if (!camera.viewProjection) return;
      view.previousViewProjection.set(camera.viewProjection);
      view.previousValid = true;
    });
  }

  /** One view's main pass and post stack, into its canvas. */
  #renderView(encoder: GPUCommandEncoder, frame: Frame3D, view: View3D, camera: RenderCamera, passIndex: number, layout: Layout) {
    const resolves = view.post.attachments;
    const written = this.#targetsWritten();
    const multisampled = this.#mainPass.samples > 1;
    const pass = encoder.beginRenderPass({
      label: 'main',
      ...this.#sources.gpu.pass('main'),
      // A target a switch took away is cleared, not written, and not resolved.
      colorAttachments: resolves.map((resolve, i): GPURenderPassColorAttachment => ({
        view: multisampled ? view.colorViews[i]! : resolve,
        ...(multisampled && written[i] && { resolveTarget: resolve }),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: !multisampled && written[i] ? 'store' : 'discard'
      })),
      depthStencilAttachment: {
        view: view.depthTexture!.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard'
      }
    });
    pass.setBindGroup(0, view.sceneBindGroup);
    if (this.#switch.sky.on) {
      pass.setPipeline(this.skyPipeline!);
      pass.draw(3);
      this.stats.drawCalls++;
    }

    this.stats.stateChanges += 2;
    if (this.#switch.opaque.on) {
      this.#drawGroupsBundled(pass, layout, 'main', passIndex, this.#mainBundle, [view.sceneBindGroup!, this.lightingBindGroup!]);
      if (this.#switch.levelFade.on && layout.fades) this.#drawGroupsBundled(pass, layout, 'main', fadingSlot(layout, passIndex), this.#mainBundle, [view.sceneBindGroup!, this.lightingBindGroup!]);
    }
    // A bundle leaves the pass with no state; the blended groups and the
    // particles, drawn directly since their order changes every frame,
    // need the frame's groups again.
    pass.setBindGroup(0, view.sceneBindGroup);
    pass.setBindGroup(1, this.lightingBindGroup);
    // Blended surfaces last, over the finished opaque depth, farthest
    // first. They share the view's cull and its indirect arguments, so
    // all this costs is a second walk of its groups.
    const transparent = this.#switch.transparent.on ? this.#transparentOrder(layout, camera) : [];
    if (transparent.length) {
      this.#drawGroups(pass, layout, 'transparent', passIndex, transparent);
      if (this.#switch.levelFade.on && layout.fades) this.#drawGroups(pass, layout, 'transparent', fadingSlot(layout, passIndex), transparent);
    }
    // Particles over everything, blended, tested against the opaque depth.
    const particleCount = this.#switch.particles.on ? this.#writeParticles(frame, camera) : 0;
    if (particleCount) {
      pass.setPipeline(this.particlePipeline!);
      pass.setBindGroup(1, this.particleBindGroup);
      pass.draw(6, particleCount);
      this.stats.drawCalls++;
    }
    pass.end();

    view.currentTexture = view.context.getCurrentTexture();
    const e = this.#effectsInUse;
    const post = frame.post ?? {};
    this.stats.drawCalls += view.post.run(encoder, view.sceneBindGroup!, view.currentTexture.createView(), {
      effects: {
        ao: e.ao && (post.ao?.intensity ?? 0) > 0,
        taa: e.taa,
        dof: e.dof && post.dof?.focus != null,
        motionBlur: e.motionBlur && (post.motionBlur?.strength ?? 0) > 0,
        autoExposure: e.autoExposure && !!post.autoExposure?.enabled,
        bloom: e.bloom && (frame.bloom?.intensity ?? 0) > 0
      },
      lut: (post.grade?.lut ?? null) as LutImage | null,
      bloomScatter: frame.bloom?.scatter ?? 0.75,
      filter: this.worldFilter,
      rect: view.rect
    });
  }

  /**
   * Lay the frame's groups out in the instance buffer — each group one
   * contiguous range, its per-frame records first and its resident batches
   * after — and prepare what the cull and the draws need: group starts,
   * indirect argument templates and the remap list's size. Per-frame
   * records are written here; batches are copied in `render`.
   */
  #assemble(frame: Frame3D, passCount: number): Layout {
    const entries = [...frame.entries()];
    const tanY = this.#lodTanY(frame);
    let total = 0;
    for (const entry of entries) {
      total += entry.instances.length;
      for (const batch of entry.batches) total += batch.count;
    }
    if (total > REMAP_INDEX) throw new Error(`WebGPURenderer: ${total} instances exceed the ${REMAP_INDEX + 1} a remap entry can name`);
    const slotCount = passCount + this.views.length;
    this.#ensureInstanceBuffer(total);
    this.#ensureRemapBuffer(Math.max(1, total * slotCount));
    this.#ensureGroupBuffers(entries.length, Math.max(1, entries.length * slotCount));

    const data = this.instanceData;
    const groups: LayoutGroup[] = [];
    const copies: Layout['copies'] = [];
    const starts = new Uint32Array(entries.length + 1);
    const lodRanges = new Float32Array(Math.max(1, entries.length) * 2);
    let first = 0;
    entries.forEach((entry, g) => {
      const start = first;
      starts[g] = start;
      for (const record of entry.instances) {
        data.set(record, first * INSTANCE_FLOATS);
        first++;
      }
      if (first > start) {
        this.#write(this.instanceBuffer!, start * INSTANCE_BYTES, data, start * INSTANCE_FLOATS, (first - start) * INSTANCE_FLOATS);
      }
      for (const batch of entry.batches) {
        copies.push({ buffer: this.#batchBuffer(batch), offset: first, count: batch.count });
        first += batch.count;
      }
      const transparent = entry.material?.alphaMode === 'blend';
      const gpu = this.#geometry(entry.geometry);
      // The shared white colour buffer must already fit the largest
      // colourless geometry before the encoder exists; see #ensureWhiteColors.
      if (!gpu.colors) this.#ensureWhiteColors(gpu.vertices);
      groups.push({
        gpu,
        near: nearestDraw(entry, tanY),
        bounds: groupBounds(entry),
        cells: groupCells(entry),
        moving: entry.instances.length > 0,
        lod: [entry.lod[0]!, Number.isFinite(entry.lod[1]) ? entry.lod[1]! : Infinity],
        material: this.#material(entry.material),
        doubleSided: !!entry.material?.doubleSided,
        transparent,
        cutout: entry.material?.alphaMode === 'mask',
        // Only a transparent group needs a place in space: the pass
        // draws them back to front and nothing else sorts.
        centroid: transparent ? groupCentroid(entry) : null,
        start,
        count: first - start
      });
      lodRanges[g * 2] = entry.lod[0]!;
      lodRanges[g * 2 + 1] = Number.isFinite(entry.lod[1]) ? entry.lod[1]! : 3.4e38;
    });
    starts[entries.length] = total;
    this.#keepFadeState(starts, lodRanges, entries.length, total);
    this.#write(this.groupStartsBuffer!, 0, starts);
    this.#write(this.groupLodBuffer!, 0, lodRanges);

    // Indirect arguments: index count and where in the remap list the
    // pass's slots for this group begin; the cull fills the instance counts.
    const args = this.argsTemplate;
    const count = slotCount * groups.length;
    for (let s = 0; s < slotCount; s++) {
      for (let g = 0; g < groups.length; g++) {
        const o = (s * groups.length + g) * 5;
        args[o] = groups[g]!.gpu.count;
        args[o + 1] = 0;
        args[o + 2] = 0;
        args[o + 3] = 0;
        args[o + 4] = s * total + groups[g]!.start;
      }
    }
    if (count) this.#write(this.argsBuffer!, 0, args, 0, count * 5);
    const fades = groups.some(({ lod }) => lod[0]! > 0 || lod[1] !== Infinity);
    return { groups, total, copies, passCount, slotCount, fades, hidden: new Uint8Array(count) };
  }

  /**
   * Room for each camera view's fade memory, which is cleared before the
   * cull when the instances it names may no longer be the same ones.
   */
  #keepFadeState(starts: Uint32Array, lodRanges: Float32Array, groups: number, total: number): void {
    const views = this.views.length;
    const fading = this.#switch.levelFade.on ? 1 : 0;
    const key = new Uint32Array(groups * 3 + 3);
    key.set(starts.subarray(0, groups + 1));
    key.set(new Uint32Array(lodRanges.buffer, lodRanges.byteOffset, groups * 2), groups + 1);
    key[groups * 3 + 1] = views;
    key[groups * 3 + 2] = fading;
    const state = this.#fadeState;
    const count = Math.max(1, views * total);
    const grown = this.#ensureFadeBuffer(count);
    if (!grown && key.length === state.key.length && key.every((v, i) => v === state.key[i])) return;
    state.key = key;
    state.clear = count * 8;
    this.#fadeOpen = new Float64Array(groups);
  }

  /** Room for count instances' fade memory; true when the buffer is new, and so holds nothing yet. */
  #ensureFadeBuffer(count: number): boolean {
    const state = this.#fadeState;
    if (state.buffer && state.capacity >= count) return false;
    state.buffer?.destroy();
    state.capacity = Math.max(count, 256, state.capacity * 2);
    state.buffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'fade state', size: state.capacity * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    if (this.argsBuffer) this.#cullBindGroup();
    return true;
  }

  /** The cull's planes, each view's frustum first and each shadow map's after them, and each pass's detail. */
  #writeCullParams(frame: Frame3D, shadows: ShadowPlan, layout: Layout) {
    if (layout.passCount > MAX_CULL_PASSES) {
      throw new Error(`WebGPURenderer: ${layout.passCount} cull passes (views + shadow maps) exceed the compiled bound of ${MAX_CULL_PASSES}`);
    }
    const data = this.cullData;
    const views = this.views;
    const counts = new Uint32Array(data.buffer, 0, 4);
    // w says where the shadow passes start, so the cull knows which
    // passes see everything and which see only casters.
    counts[0] = layout.passCount; counts[1] = layout.total; counts[2] = layout.groups.length; counts[3] = views.length;
    views.forEach((view, i) => {
      const camera = (i === 0 ? frame.camera : view.camera) ?? frame.camera;
      mat4.frustumPlanes(camera.viewProjection ?? IDENTITY, data.subarray(4 + i * 24, 4 + (i + 1) * 24));
    });
    const detail = data.subarray(CULL_DETAIL);
    detail.fill(0);
    const shadowDetail = this.#switch.shadowDetail.on;
    shadows.passes.forEach((pass, i) => {
      const o = 4 + (views.length + i) * 24;
      mat4.frustumPlanes(pass.matrix, data.subarray(o, o + 24));
      if (shadowDetail && pass.halfWidth) detail[views.length + i] = 1 / pass.halfWidth;
    });
    data[CULL_FADE] = this.#switch.levelFade.on ? LEVEL_FADE_SECONDS : 0;
    data[CULL_FADE + 1] = this.lodDistance;
    data[CULL_FADE + 2] = this.frameNow / 1000;
    this.#write(this.cullParams!, 0, data);
    this.#hideEmptyGroups(frame, layout);
  }

  /**
   * Which groups the cull will leave empty in each pass, by the cull's own
   * tests run on each group's cells: level of detail, frustum, and casting
   * for a shadow pass. A draw costs Dawn and the driver work even with no
   * instances, and in a large place most groups are empty in most passes.
   */
  /** The view's tan(fov/2) as the levels of detail see it: `lodDistance` scales every coverage. */
  #lodTanY(frame: Frame3D): number {
    return Math.tan((frame.camera?.fov ?? Math.PI / 3) / 2) / this.lodDistance;
  }

  #hideEmptyGroups(frame: Frame3D, layout: Layout): void {
    if (!this.#switch.drawSkipping.on) return;
    const { groups, passCount, slotCount, hidden } = layout;
    const { x, y, z } = frame.camera.position ?? ZERO;
    const tanY = this.#lodTanY(frame);
    const planes = this.cullData.subarray(4);
    const detail = this.cullData.subarray(CULL_DETAIL);
    const fadeSeconds = this.cullData[CULL_FADE]!;
    const views = this.views.length;
    const G = groups.length;
    // Each slot's pass, and whether it holds a view's fading instances.
    const passOf = (s: number) => (s < passCount ? s : s - passCount);
    const slots = fadeSeconds > 0 ? slotCount : passCount;
    if (fadeSeconds > 0) this.#openFades(layout, x, y, z, tanY, fadeSeconds);
    const now = this.frameNow / 1000;
    // The slots that still see nothing of the group and could see the block.
    const open = new Int32Array(slots);
    const coverage = CELL_COVERAGE;
    hidden.fill(1);
    for (let g = 0; g < G; g++) {
      const group = groups[g]!;
      const low = group.lod[0], high = group.lod[1];
      // A group of one level is at it everywhere: in every steady slot and never fading.
      const everyLevel = low <= 0 && high === Infinity;
      const fading = this.#fadeOpen[g]! > now;
      const atLevel = (s: number, p: number) => s >= passCount ? fading : everyLevel || cellAtLevel(coverage, detail[p]!, low, high);
      for (const cells of group.cells) {
        for (let o = 0; o < cells.length;) {
          const children = o + CELL_FLOATS + 1;
          const next = children + cells[o + CELL_FLOATS]! * CELL_FLOATS;
          let opened = 0;
          const casts = cells[o + 8]! >= 0.5;
          if (!everyLevel) cellCoverage(cells, o, x, y, z, tanY, coverage);
          for (let s = 0; s < slots; s++) {
            const p = passOf(s);
            if (hidden[s * G + g] && (casts || p < views) && atLevel(s, p) && !cellOutside(cells, o, planes, p * 24)) open[opened++] = s;
          }
          for (let c = children; c < next && opened; c += CELL_FLOATS) {
            const casts = cells[c + 8]! >= 0.5;
            if (!everyLevel) cellCoverage(cells, c, x, y, z, tanY, coverage);
            for (let i = opened - 1; i >= 0; i--) {
              const s = open[i]!;
              const p = passOf(s);
              if ((!casts && p >= views) || !atLevel(s, p) || cellOutside(cells, c, planes, p * 24)) continue;
              hidden[s * G + g] = 0;
              open[i] = open[--opened]!;
            }
          }
          o = next;
        }
      }
    }
  }

  /**
   * Keeps each group's fading draws for as long as the cull may be fading
   * one of its instances: the fade's length from any frame in which one may
   * have crossed a boundary of the group's range. An instance crosses when
   * the boundary lies between its coverage last frame and now, and the
   * camera has moved step since, so each distance was within step of
   * today's. A change of lens or lodDistance may cross any, and so may
   * instances that move themselves.
   */
  #openFades(layout: Layout, x: number, y: number, z: number, tanY: number, seconds: number): void {
    const last = this.#fadeCamera;
    const step = Math.hypot(x - last.x, y - last.y, z - last.z);
    const zoomed = tanY !== last.tanY;
    Object.assign(last, { x, y, z, tanY });
    const until = this.frameNow / 1000 + seconds + FADE_MARGIN_SECONDS;
    const coverage = CELL_COVERAGE;
    const straddles = (low: number, high: number) => crosses(coverage, low) || crosses(coverage, high);
    layout.groups.forEach((group, g) => {
      const [low, high] = group.lod;
      if (low <= 0 && high === Infinity) return;
      if (zoomed || group.moving) { this.#fadeOpen[g] = until; return; }
      for (const cells of group.cells) {
        for (let o = 0; o < cells.length;) {
          const children = o + CELL_FLOATS + 1;
          const next = children + cells[o + CELL_FLOATS]! * CELL_FLOATS;
          cellCoverage(cells, o, x, y, z, tanY, coverage, step);
          if (straddles(low, high)) {
            for (let c = children; c < next; c += CELL_FLOATS) {
              cellCoverage(cells, c, x, y, z, tanY, coverage, step);
              if (straddles(low, high)) { this.#fadeOpen[g] = until; return; }
            }
          }
          o = next;
        }
      }
    });
  }

  /** A resident batch's GPU copy, uploaded on first sight and again when it has grown. */
  #batchBuffer(batch: StaticBatch): GPUBuffer {
    let gpu = this.batchCache.get(batch);
    if (gpu && gpu.version === batch.version) return gpu.buffer;
    const records = batch.records;
    if (!gpu || gpu.capacity < records.length) {
      gpu?.buffer.destroy();
      const buffer = this.memory.buffer(this.device!, 'buffers', {
        label: 'static batch', size: Math.max(records.byteLength, 4), usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      gpu = { buffer, version: -1, capacity: records.length };
      this.batchCache.set(batch, gpu);
    }
    this.#write(gpu.buffer, 0, records);
    gpu.version = batch.version;
    return gpu.buffer;
  }

  #forgetStats(): null {
    this.stats.drawn = this.stats.casters = this.stats.triangles = this.stats.casterTriangles = null;
    return null;
  }

  /** Copy the cull's indirect arguments into a free staging buffer, to be read once the GPU is done with them. */
  #stageStats(encoder: GPUCommandEncoder, layout: Layout): StagingSlot | null {
    const argsBytes = layout.slotCount * layout.groups.length * ARGS_BYTES;
    const size = Math.max(4, argsBytes);
    let slot = this.staging.find((s) => !s.pending && s.size >= size);
    if (!slot) {
      if (this.staging.filter((s) => !s.pending).length >= 3) return null;
      slot = { buffer: null, size: 0, pending: false };
      this.staging.push(slot);
    }
    if (slot.size < size) {
      slot.buffer?.destroy();
      slot.buffer = this.memory.buffer(this.device!, 'buffers', { label: 'stats staging', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      slot.size = size;
    }
    if (argsBytes) encoder.copyBufferToBuffer(this.argsBuffer!, 0, slot.buffer!, 0, argsBytes);
    slot.pending = true;
    slot.layout = {
      passCount: layout.passCount, viewCount: this.views.length,
      indexCounts: layout.groups.map((g) => g.gpu.count)
    };
    return slot;
  }

  /** Read a staged frame's statistics when the GPU has finished with them. */
  #readStats(slot: StagingSlot) {
    const { passCount, viewCount, indexCounts } = slot.layout!;
    const buffer = slot.buffer!;
    const promise = buffer.mapAsync(GPUMapMode.READ).then(() => {
      // The renderer may have been destroyed while the map was pending.
      if (!this.device || buffer !== slot.buffer) return;
      const view = new DataView(buffer.getMappedRange());
      let drawn = 0, casters = 0, triangles = 0, casterTriangles = 0;
      const groups = indexCounts.length;
      for (let p = 0; p < passCount; p++) {
        for (let g = 0; g < groups; g++) {
          const count = view.getUint32((p * groups + g) * ARGS_BYTES + 4, true);
          // The readout reports the primary view; the other views' passes
          // are neither its draws nor shadow casters.
          if (p === 0) { drawn += count; triangles += count * indexCounts[g]! / 3; }
          else if (p >= viewCount) { casters += count; casterTriangles += count * indexCounts[g]! / 3; }
        }
      }
      // The primary view's fading slot: instances drawn at both levels count at each.
      for (let g = 0; g < groups; g++) {
        const count = view.getUint32((passCount * groups + g) * ARGS_BYTES + 4, true);
        drawn += count; triangles += count * indexCounts[g]! / 3;
      }
      buffer.unmap();
      if (!this.gpuTiming) return;
      this.stats.drawn = drawn;
      this.stats.casters = casters;
      this.stats.triangles = Math.round(triangles);
      this.stats.casterTriangles = Math.round(casterTriangles);
    }).catch(() => {}).finally(() => { slot.pending = false; });
    this.statsPending = promise;
  }

  /** Resolves when the statistics of the last frame drawn for an asker have been read. For tests. */
  async flushStats() {
    await this.device?.queue.onSubmittedWorkDone();
    await this.statsPending;
  }

  /** Every skinned instance's joint matrices, back to back, as the instances' offsets expect. */
  /** Room for `count` morph weights; grows like the joint buffer. */
  #ensureMorphBuffer(count: number) {
    if (this.morphBuffer && this.morphCapacity >= count) return;
    const capacity = Math.max(count, 16, (this.morphCapacity ?? 0) * 2);
    this.morphBuffer?.destroy();
    this.morphBuffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'morph weights', size: capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.morphCapacity = capacity;
    this.morphData = new Float32Array(capacity);
    if (this.instanceBuffer) this.#sceneBindGroup();
  }

  #uploadMorphs(frame: Frame3D) {
    const count = frame.morphCount ?? 0;
    if (!count) return;
    this.#ensureMorphBuffer(count);
    let offset = 0;
    for (const weights of frame.morphWeights) {
      this.morphData.set(weights, offset);
      offset += weights.length;
    }
    this.#write(this.morphBuffer!, 0, this.morphData, 0, count);
  }

  #uploadJoints(frame: Frame3D) {
    const count = frame.jointCount ?? 0;
    if (!count) return;
    this.#ensureJointBuffer(count);
    let offset = 0;
    for (const skin of frame.skins) {
      this.jointData.set(skin, offset);
      offset += skin.length;
    }
    this.#write(this.jointBuffer!, 0, this.jointData, 0, count * 16);
  }

  /** A joint buffer for at least `count` matrices; the scene bind group is rebuilt when it grows. */
  #ensureJointBuffer(count: number) {
    if (this.jointBuffer && this.jointCapacity >= count) return;
    const capacity = Math.max(count, 64, this.jointCapacity * 2);
    this.jointBuffer?.destroy();
    this.jointBuffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'joints', size: capacity * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.jointCapacity = capacity;
    this.jointData = new Float32Array(capacity * 16);
    if (this.instanceBuffer) this.#sceneBindGroup();
  }

  /**
   * Point the scene group at a decoded HDR panorama, or at nothing.
   * Uploading is the texture cache's business and happens once per
   * image; this only rebuilds the bind group when the image changes,
   * since every pass in the frame reads through it.
   * `image` is from `hdr.js`, or null for the procedural sky.
   */
  #useEnvironment(image: DecodedImage | null) {
    if (image === this.environmentImage) return;
    this.environmentImage = image;
    this.environmentTexture = image ? this.textures!.equirect(image as { width: number; height: number; data: Uint16Array }) : null;
    this.#sceneBindGroup();
  }

  /** Rebuild the bind groups that hold shared buffers, for every view. */
  #sceneBindGroup() {
    for (const view of this.views) this.#viewBindGroups(view);
    this.cullSceneBindGroup = this.device!.createBindGroup({
      layout: this.cullSceneLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.frameUniform! } },
        { binding: 1, resource: { buffer: this.instanceBuffer! } }
      ]
    });
    this.clusterSceneBindGroup ??= this.device!.createBindGroup({
      layout: this.clusterSceneLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.frameUniform! } },
        { binding: 2, resource: { buffer: this.lightBuffer! } }
      ]
    });
  }

  /**
   * One view's bind groups: the scene group (shared buffers plus the
   * view's own cluster grid) and the cluster pass's write-side group.
   */
  #viewBindGroups(view: View3D) {
    view.sceneBindGroup = this.device!.createBindGroup({
      layout: this.sceneBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.frameUniform! } },
        { binding: 1, resource: { buffer: this.instanceBuffer! } },
        { binding: 2, resource: { buffer: this.lightBuffer! } },
        { binding: 3, resource: { buffer: this.jointBuffer! } },
        { binding: 4, resource: { buffer: this.remapBuffer! } },
        { binding: 5, resource: { buffer: view.clusterCountBuffer } },
        { binding: 6, resource: { buffer: view.clusterIndexBuffer } },
        { binding: 7, resource: (this.environmentTexture ?? this.textures!.blackHDR).createView() },
        { binding: 8, resource: this.textures!.sampler },
        { binding: 9, resource: { buffer: this.morphBuffer! } }
      ]
    });
    view.clusterBindGroup ??= this.device!.createBindGroup({
      layout: this.clusterBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: view.clusterCountBuffer } },
        { binding: 1, resource: { buffer: view.clusterIndexBuffer } }
      ]
    });
  }

  #cullBindGroup() {
    this.cullBindGroup = this.device!.createBindGroup({
      layout: this.cullBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.cullParams! } },
        { binding: 1, resource: { buffer: this.groupStartsBuffer! } },
        { binding: 2, resource: { buffer: this.argsBuffer! } },
        { binding: 3, resource: { buffer: this.remapBuffer! } },
        { binding: 4, resource: { buffer: this.groupLodBuffer! } },
        { binding: 5, resource: { buffer: this.#fadeState.buffer! } }
      ]
    });
  }

  /** Room in the remap list for `count` slots (instances times passes). */
  #ensureRemapBuffer(count: number) {
    if (this.remapBuffer && this.remapCapacity >= count) return;
    const capacity = Math.max(count, 256, this.remapCapacity * 2);
    this.remapBuffer?.destroy();
    this.remapBuffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'remap', size: capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.remapCapacity = capacity;
    if (this.instanceBuffer) this.#sceneBindGroup();
    if (this.argsBuffer) this.#cullBindGroup();
  }

  /** Room for `groups` group starts and `args` indirect records. */
  #ensureGroupBuffers(groups: number, args: number) {
    let changed = false;
    if (!this.groupStartsBuffer || this.groupStartsCapacity < groups + 1) {
      const capacity = Math.max(groups + 1, 16, this.groupStartsCapacity * 2);
      this.groupStartsBuffer?.destroy();
      this.groupStartsBuffer = this.memory.buffer(this.device!, 'buffers', {
        label: 'group starts', size: capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.groupLodBuffer?.destroy();
      this.groupLodBuffer = this.memory.buffer(this.device!, 'buffers', {
        label: 'group lod ranges', size: capacity * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.groupStartsCapacity = capacity;
      changed = true;
    }
    if (!this.argsBuffer || this.argsCapacity < args) {
      const capacity = Math.max(args, 16, this.argsCapacity * 2);
      this.argsBuffer?.destroy();
      this.argsBuffer = this.memory.buffer(this.device!, 'buffers', {
        label: 'indirect args', size: capacity * ARGS_BYTES,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      this.argsCapacity = capacity;
      this.argsTemplate = new Uint32Array(capacity * 5);
      changed = true;
    }
    if (changed) this.#cullBindGroup();
  }

  /** The frame's lights into the light buffer; the count rides in the frame uniform. */
  #uploadLights(frame: Frame3D) {
    const lights = frame.lights ?? [];
    const count = Math.min(lights.length, MAX_LIGHTS);
    if (!count) return;
    for (let i = 0; i < count; i++) this.lightData.set(lights[i]!, i * LIGHT_FLOATS);
    this.#write(this.lightBuffer!, 0, this.lightData, 0, count * LIGHT_FLOATS);
  }

  /**
   * One indirect instanced, indexed draw per group for the given pass: the
   * arguments the cull wrote hold how many of the group's instances that
   * pass sees. A group the pass sees nothing of still costs the call, and
   * nothing else. The shadow pass binds no material and reads no texture
   * coordinates.
   */
  /**
   * The blended groups, farthest from the eye first.
   *
   * Sorting is per group, not per instance: the instances inside one
   * are drawn in the order the cull's atomic appends happened to
   * produce, which no CPU-side pass can see. That is right when a
   * material's instances do not overlap each other — separate lamps,
   * separate windows — and wrong when they do, where it shows as the
   * two surfaces blending in an arbitrary order. The fix is a GPU sort
   * of the remap list, which waits for a scene that needs it.
   *
   * Returns indices into `layout.groups`.
   */
  #transparentOrder(layout: Layout, camera: RenderCamera | null): number[] {
    const order = [];
    for (let g = 0; g < layout.groups.length; g++) {
      if (layout.groups[g]!.transparent) order.push(g);
    }
    if (order.length < 2) return order;
    const eye = camera?.position ?? ZERO;
    const depth = new Map();
    for (const g of order) {
      const c = layout.groups[g]!.centroid!;
      const dx = c[0]! - eye.x, dy = c[1]! - eye.y, dz = c[2]! - eye.z;
      depth.set(g, dx * dx + dy * dy + dz * dz);
    }
    order.sort((a, b) => depth.get(b) - depth.get(a));
    return order;
  }

  /**
   * Issue one indirect draw per group for a pass.
   *
   * `which` picks both the pipeline and which groups take part: 'main'
   * is the opaque half, 'transparent' the blended half in the order
   * `order` gives (back to front), and 'shadow' everything that casts.
   *
   * @param {number[]} [order] - Group indices to draw, in order; all of them by default
   */
  /**
   * Everything a pass's draws depend on but the indirect arguments the
   * cull writes each frame: the indirect buffer, the shared vertex
   * buffers, and each group's geometry, material and pipeline choice.
   * While two frames' signatures match, a recorded bundle replays them.
   */
  #layoutSignature(layout: Layout): unknown[] {
    const out: unknown[] = [this.argsBuffer, this.whiteColorBuffer, this.emptyMorphGroup, layout.groups.length];
    // Each group's nearest draw distance depends on it, and so does what a pass skips.
    for (const group of layout.groups) out.push(group.near);
    for (const group of layout.groups) out.push(group.gpu!, group.gpu.morphGroup, group.material, group.transparent, group.doubleSided, group.cutout);
    return out;
  }

  /**
   * A pass's opaque draws from a render bundle: recorded the first time,
   * replayed every frame after while the layout's signature and the bind
   * groups the bundle set stay the same. Encoding ten thousand draws a
   * frame — every group, in every shadow pass — was most of a frame's CPU
   * time, and the draws only change when the groups do: the cull decides
   * the instance counts on the GPU, and the bundle reads them from the
   * indirect buffer like the direct draws did.
   */
  #drawGroupsBundled(pass: GPURenderPassEncoder, layout: Layout, which: 'main' | 'shadow', passIndex: number, formats: GPURenderBundleEncoderDescriptor, binds: GPUBindGroup[], limits: PassLimits = NO_LIMITS) {
    // By slot, not by view: a view's fading slot moves with the number of
    // shadow passes, and a list replayed at another slot's offsets draws that slot.
    const key = `${which}:${passIndex}`;
    // Which groups this pass can skip, as a hash: a pass that skips a
    // different set records again.
    let skipped = 0;
    const base = passIndex * layout.groups.length;
    for (let g = 0; g < layout.groups.length; g++) {
      if (layout.hidden[base + g] || outOfReach(layout.groups[g]!, limits)) skipped = Math.imul(skipped ^ (g + 1), 2654435761) | 0;
    }
    let entry = this.bundles.get(key);
    const reason = entry ? outdated(entry, skipped, binds) : this.#droppedBundles.get(key) ?? 'new pass';
    if (!entry || reason) {
      this.profiler.count(this.#sources.drawListsRecorded[reason!]);
      this.#droppedBundles.delete(key);
      const encoder = this.device!.createRenderBundleEncoder({ label: key, ...formats });
      binds.forEach((group, i) => encoder.setBindGroup(i, group));
      const draws = this.stats.drawCalls, changes = this.stats.stateChanges;
      this.#drawGroups(encoder, layout, which, passIndex, null, limits);
      entry = { bundle: encoder.finish(), binds, skipped, draws: this.stats.drawCalls - draws, changes: this.stats.stateChanges - changes };
      this.stats.drawCalls = draws;
      this.stats.stateChanges = changes;
      this.bundles.set(key, entry);
    }
    pass.executeBundles([entry.bundle]);
    // The draws still happen on the GPU; the statistics count them as before.
    this.stats.drawCalls += entry.draws;
    this.stats.stateChanges += entry.changes;
  }

  #drawGroups(pass: PassEncoder, layout: Layout, which: 'main' | 'shadow' | 'transparent', passIndex: number, order: number[] | null = null, limits: PassLimits = NO_LIMITS) {
    const { groups } = layout;
    // A view's fading slot draws its opaque groups with the dither, which may discard.
    const fading = passIndex >= layout.passCount;
    let boundMaterial: GPUBindGroup | null = null;
    let boundPipeline: GPURenderPipeline | null = null;
    const indices = order ?? groups.keys();
    for (const g of indices) {
      const group = groups[g]!;
      // The opaque pass skips blended groups; the transparent pass is
      // given exactly its own, so it never has to check.
      if (which === 'main' && group.transparent) continue;
      // The cull would give it no instances, but the draw would still be issued.
      if (layout.hidden[passIndex * groups.length + g] || outOfReach(group, limits)) continue;
      // A group of one level never fades.
      if (fading && group.lod[0]! <= 0 && group.lod[1] === Infinity) continue;
      const gpu = group.gpu;
      // Skinned geometry takes the skinning pipeline and a two-sided
      // material the uncull one; switch only on change. A two-sided blended
      // group is drawn twice, back faces then front faces (see
      // `transparentBackPipelines`).
      const skin = gpu.skinned ? 1 : 0;
      const pipelines = which === 'shadow'
        ? [group.cutout ? this.shadowCutoutPipelines![skin]! : gpu.skinned ? this.shadowSkinnedPipeline! : this.shadowPipeline!]
        : which === 'transparent' && group.doubleSided
          ? [this.transparentBackPipelines![skin]!, this.transparentPipelines![skin]![0]!]
          : [(which === 'transparent' ? this.transparentPipelines : group.cutout ? this.cutoutPipelines : fading ? this.fadingPipelines : this.meshPipelines)![skin]![group.doubleSided ? 1 : 0]!];
      for (const pipeline of pipelines) {
        if (pipeline !== boundPipeline) {
          pass.setPipeline(pipeline);
          boundPipeline = pipeline;
          this.stats.stateChanges++;
        }
        pass.setVertexBuffer(0, gpu.positions);
        pass.setVertexBuffer(1, gpu.normals);
        pass.setVertexBuffer(2, gpu.uvs);
        // The shadow pass reads no tangents or colours, so its skin
        // buffers sit earlier; the transparent pass runs the mesh shader
        // and takes the mesh layout.
        const mesh = which !== 'shadow';
        if (mesh) {
          pass.setVertexBuffer(3, gpu.tangents);
          pass.setVertexBuffer(4, gpu.colors ?? this.whiteColorBuffer!);
        }
        if (gpu.skinned) {
          pass.setVertexBuffer(mesh ? 5 : 3, gpu.joints!);
          pass.setVertexBuffer(mesh ? 6 : 4, gpu.weights!);
        }
        if (group.material !== boundMaterial) {
          pass.setBindGroup(2, group.material);
          boundMaterial = group.material;
          this.stats.stateChanges++;
        }
        pass.setBindGroup(3, gpu.morphGroup ?? this.emptyMorphGroup);
        pass.setIndexBuffer(gpu.index, gpu.format);
        pass.drawIndexedIndirect(this.argsBuffer!, (passIndex * groups.length + g) * ARGS_BYTES);
        this.stats.drawCalls++;
      }
    }
  }

  /**
   * Let go of everything a model holds on the GPU: its parts' vertex and
   * index buffers, its materials' bind groups and uniforms, and the
   * textures those name. The caches are keyed on the model's own CPU
   * objects, so a later draw of the same model simply uploads it again —
   * this trades memory for an upload, never for correctness.
   *
   * Streaming calls it for a model that has gone far away; a scene calls
   * it for every model it owns when it unloads, which is what used to
   * leak a level's worth of GPU memory on every scene change.
   * `model` is a `gltf.js` model; returns bytes of texture memory released.
   */
  unloadModel(model: Model | null | undefined): number {
    if (!model || !this.device) return 0;
    const before = this.textures?.bytes ?? 0;
    const seen = new Set();
    const levels = model.lods?.length ? model.lods : [{ parts: model.parts ?? [] }];
    for (const level of levels) {
      for (const part of level.parts ?? []) {
        const gpu = part.geometry && this.geometryCache.get(part.geometry);
        if (gpu) {
          for (const buffer of [gpu.positions, gpu.normals, gpu.uvs, gpu.tangents, gpu.colors,
            gpu.joints, gpu.weights, gpu.index]) buffer?.destroy();
          for (const buffer of this.morphBuffers.get(part.geometry) ?? []) buffer.destroy();
          this.morphBuffers.delete(part.geometry);
          this.geometryCache.delete(part.geometry);
        }
        const material = part.material;
        if (!material || seen.has(material)) continue;
        seen.add(material);
        this.#releaseMaterial(material);
      }
    }
    return before - (this.textures?.bytes ?? 0);
  }

  /**
   * Let go of materials made outside a model (a scene's surface
   * materials): their uniforms, bind groups and the textures they name.
   * Returns bytes of texture memory released.
   */
  unloadMaterials(materials: Iterable<Material3D>): number {
    if (!this.device) return 0;
    const before = this.textures?.bytes ?? 0;
    for (const material of materials) this.#releaseMaterial(material);
    return before - (this.textures?.bytes ?? 0);
  }

  #releaseMaterial(material: Material3D): void {
    this.materialUniforms.get(material)?.destroy();
    this.materialUniforms.delete(material);
    this.materialCache.delete(material);
    for (const slot of ['baseColorTexture', 'metallicRoughnessTexture', 'normalTexture',
      'occlusionTexture', 'emissiveTexture'] as const) {
      // The decoded image on the slot is what `TextureCache3D` is keyed by.
      const image = material[slot];
      if (image) this.textures?.release(image);
    }
  }

  /** Bytes of GPU texture memory the loaded models currently hold. */
  get textureBytes(): number {
    return this.textures?.bytes ?? 0;
  }

  /** The bind group for a glTF material, or the default for none, made on first sight. */
  #material(material: Material3D | null): GPUBindGroup {
    if (!material) return this.defaultMaterial!;
    let group = this.materialCache.get(material);
    if (!group) this.materialCache.set(material, group = this.#materialBindGroup(material));
    return group;
  }

  #materialBindGroup(material: Material3D | null): GPUBindGroup {
    const device = this.device!;
    const textures = this.textures!;
    const data = new Float32Array(MATERIAL_UNIFORM_FLOATS);
    const base = material?.baseColor ?? [1, 1, 1, 1];
    data.set(base, 0);
    data[4] = material?.metallic ?? 1;
    data[5] = material?.roughness ?? 1;
    data[6] = material?.normalScale ?? 1;
    data[7] = material?.alphaCutoff ?? 0.5;
    const emissive = material?.emissive ?? [0, 0, 0];
    data[8] = emissive[0]!; data[9] = emissive[1]!; data[10] = emissive[2]!;
    data[11] = material?.occlusionTexture ? (material.occlusionStrength ?? 1) : 0;
    const uv = material?.uvTransform;
    data[12] = uv?.scale[0] ?? 1; data[13] = uv?.scale[1] ?? 1; data[14] = uv?.offset[0] ?? 0; data[15] = uv?.offset[1] ?? 0;
    data[16] = uv?.rotation ?? 0;
    data[17] = material?.alphaMode === 'mask' ? 1 : material?.alphaMode === 'blend' ? 2 : 0;
    data[18] = material?.normalTexture ? 1 : 0;
    data[19] = material?.doubleSided ? 1 : 0;
    data[20] = material?.specularF0 ?? 0.04;
    // Metres per texture tile for world-planar mapping; 0 keeps the mesh's own uvs.
    data[21] = material?.worldScale ?? 0;
    data[22] = material?.foliage ? 1 : 0;
    data[23] = material?.sway ? (material.foliage ? 2 : 1) : 0;
    data[24] = material?.clearcoat ?? 0;
    data[25] = material?.clearcoatRoughness ?? 0;
    data[26] = material?.planarFrame === 'own' ? 1 : 0;
    const uniform = this.memory.buffer(device, 'buffers', {
      label: `material ${material?.name ?? 'default'}`,
      size: data.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.#write(uniform, 0, data);
    if (material) this.materialUniforms.set(material, uniform);
    const texture = (image: DecodedImage, fallback: GPUTexture, srgb: boolean) => (image ? textures.get(image, { srgb }) : fallback).createView();
    return device.createBindGroup({
      label: `material ${material?.name ?? 'default'}`,
      layout: this.materialBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: textures.sampler },
        { binding: 2, resource: texture(material?.baseColorTexture, textures.whiteSRGB, true) },
        { binding: 3, resource: texture(material?.metallicRoughnessTexture, textures.white, false) },
        // White, not black: a material with an emissive factor and no map glows by the factor, as glTF says.
        { binding: 4, resource: texture(material?.emissiveTexture, textures.whiteSRGB, true) },
        { binding: 5, resource: texture(material?.normalTexture, textures.flatNormal, false) },
        { binding: 6, resource: texture(material?.occlusionTexture, textures.white, false) }
      ]
    });
  }

  /**
   * The frame's particle fields into their uniform; returns how many
   * particles to draw. A field with `follow` (motes, by default) is
   * centred on the camera, so the air around the viewer is always full.
   */
  #writeParticles(frame: Frame3D, camera: RenderCamera | null): number {
    const fields = (frame.particles ?? []).slice(0, MAX_PARTICLE_FIELDS);
    if (!fields.length) return 0;
    const data = this.particleData;
    data.fill(0);
    let total = 0;
    fields.forEach((f, k) => {
      const o = 4 + k * 16;
      const smoke = f.kind === 'smoke';
      const at = !smoke && f.follow !== false && camera?.position ? [camera.position.x, camera.position.y, camera.position.z] : (f.center ?? [0, 0, 0]);
      const count = Math.max(0, Math.floor(f.count ?? 0));
      data.set([...at, smoke ? 1 : 0], o);
      data.set([...(f.extent ?? [10, 4, 10]), count], o + 4);
      data.set([...(f.color ?? [1, 1, 1]), f.opacity ?? 0.5], o + 8);
      data.set([f.radius ?? 0.03, f.speed ?? 0.3, f.emissive ?? 0, total], o + 12);
      total += count;
    });
    new Uint32Array(data.buffer, 0, 4)[0] = fields.length;
    this.#write(this.particleUniform!, 0, data);
    return total;
  }

  /** An instance buffer for at least `count` instances, grown geometrically so frames settle on one. */
  #ensureInstanceBuffer(count: number) {
    if (this.instanceBuffer && this.instanceCapacity >= count) return;
    // Doubling must not step past the binding limit when `count` itself fits under it.
    const limit = Math.floor(this.device!.limits.maxStorageBufferBindingSize / (INSTANCE_FLOATS * 4));
    const capacity = Math.max(count, Math.min(Math.max(256, this.instanceCapacity * 2), limit));
    this.instanceBuffer?.destroy();
    this.instanceBuffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'instances',
      size: capacity * INSTANCE_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.instanceCapacity = capacity;
    this.instanceData = new Float32Array(capacity * INSTANCE_FLOATS);
    this.#sceneBindGroup();
  }

  /**
   * One shared all-white colour buffer, grown to the largest vertex
   * count that asks, bound wherever a geometry carries no colours of
   * its own — four bytes a vertex once, instead of a pipeline variant.
   *
   * Grown only here, from `#assemble`, before the frame's command
   * encoder exists. Growing it mid-encode destroyed a buffer the
   * encoder had already recorded, and one destroyed binding fails the
   * whole submit — the frame is simply discarded, which on a level with
   * a wide spread of geometry sizes reads as the screen going black.
   */
  #ensureWhiteColors(vertices: number) {
    if (this.whiteColorBuffer && this.whiteColorCapacity >= vertices) return;
    const capacity = Math.max(vertices, 4096, (this.whiteColorCapacity ?? 0) * 2);
    this.whiteColorBuffer?.destroy();
    this.whiteColorBuffer = this.memory.buffer(this.device!, 'geometry', {
      label: 'white vertex colors', size: capacity * 4, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true
    });
    new Uint8Array(this.whiteColorBuffer.getMappedRange()).fill(255);
    this.whiteColorBuffer.unmap();
    this.#sources.uploaded(capacity * 4);
    this.whiteColorCapacity = capacity;
  }

  /** A geometry's morph deltas and their shape, bound as group 3. */
  #morphGroup(morphs: { count: number; vertices: number; deltas: Float32Array }, upload: UploadFn, geometry: Geometry3D | null): GPUBindGroup {
    const deltas = upload(morphs.deltas, GPUBufferUsage.STORAGE, 'morph deltas');
    const info = this.memory.buffer(this.device!, 'buffers', {
      label: 'morph info', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.#write(info, 0, new Uint32Array([morphs.count, morphs.vertices, 0, 0]));
    if (geometry) this.morphBuffers.set(geometry, [deltas, info]);
    return this.device!.createBindGroup({
      layout: this.morphBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: deltas } },
        { binding: 1, resource: { buffer: info } }
      ]
    });
  }

  #write(buffer: GPUBuffer, offset: number, data: Float32Array | Uint32Array, first = 0, count = data.length - first): void {
    this.device!.queue.writeBuffer(buffer, offset, data, first, count);
    this.#sources.uploaded(count * data.BYTES_PER_ELEMENT);
  }

  /** The GPU copy of a geometry, uploaded on first sight. */
  #geometry(geometry: Geometry3D): GpuGeometry {
    let gpu = this.geometryCache.get(geometry);
    if (gpu) return gpu;
    const upload: UploadFn = (array, usage, label) => {
      const buffer = this.memory.buffer(this.device!, 'geometry', {
        label, size: Math.ceil(array.byteLength / 4) * 4, usage, mappedAtCreation: true
      });
      const Ctor = array.constructor as new (b: ArrayBuffer, offset: number, length: number) => typeof array;
      new Ctor(buffer.getMappedRange(), 0, array.length).set(array as never);
      buffer.unmap();
      this.#sources.uploaded(array.byteLength);
      return buffer;
    };
    gpu = {
      positions: upload(geometry.positions, GPUBufferUsage.VERTEX, 'positions'),
      normals: upload(geometry.normals, GPUBufferUsage.VERTEX, 'normals'),
      uvs: upload(geometry.uvs ?? new Float32Array((geometry.positions.length / 3) * 2), GPUBufferUsage.VERTEX, 'uvs'),
      // A geometry without tangents (a primitive) gets zeros; its material
      // has no normal map, so the shader never reads them.
      tangents: upload(geometry.tangents ?? new Float32Array((geometry.positions.length / 3) * 4), GPUBufferUsage.VERTEX, 'tangents'),
      colors: geometry.colors ? upload(geometry.colors, GPUBufferUsage.VERTEX, 'vertex colors') : null,
      morphGroup: geometry.morphs ? this.#morphGroup(geometry.morphs, upload, geometry) : null,
      vertices: geometry.positions.length / 3,
      skinned: !!geometry.skinned,
      joints: geometry.skinned ? upload(geometry.joints!, GPUBufferUsage.VERTEX, 'joints') : null,
      weights: geometry.skinned ? upload(geometry.weights!, GPUBufferUsage.VERTEX, 'weights') : null,
      index: upload(geometry.indices, GPUBufferUsage.INDEX, 'indices'),
      count: geometry.indices.length,
      format: geometry.indices instanceof Uint32Array ? 'uint32' : 'uint16'
    };
    this.geometryCache.set(geometry, gpu);
    return gpu;
  }

  /**
   * The frame uniform for one view's camera. Written once per view per
   * frame, between submits: the buffer is one, and the queue's ordering of
   * writes and submits is what gives each view's passes its own contents.
   */
  #writeFrameUniform(frame: Frame3D, shadows: ShadowPlan, view: View3D, camera: RenderCamera) {
    const data = this.frameData;
    const vp = camera.viewProjection ?? IDENTITY;
    // The sub-pixel jitter for temporal anti-aliasing: a Halton (2, 3)
    // point per frame, in NDC of this view's surface. Off with TAA, so
    // the image is steady.
    let jx = 0, jy = 0;
    if (this.#effectsInUse.taa) {
      const i = (this.frameCounter % 8) + 1;
      jx = (halton(i, 2) - 0.5) * 2 / view.worldWidth;
      jy = (halton(i, 3) - 0.5) * 2 / view.worldHeight;
    }
    // Translate in clip space: x' = x + jx * w, which is row 0, column 3.
    const jittered = this.jitteredViewProjection;
    jittered.set(vp);
    jittered[12]! += jx * vp[15]!; jittered[13]! += jy * vp[15]!;
    jittered[0]! += jx * vp[3]!; jittered[1]! += jy * vp[3]!;
    jittered[4]! += jx * vp[7]!; jittered[5]! += jy * vp[7]!;
    jittered[8]! += jx * vp[11]!; jittered[9]! += jy * vp[11]!;
    data.set(jittered, 0);
    data.set(camera.view ?? IDENTITY, 16);
    if (camera.inverseViewProjection) data.set(camera.inverseViewProjection, 32);
    else mat4.invert(camera.viewProjection ?? IDENTITY, data.subarray(32, 48));
    for (let i = 0; i < shadows.cascades.length; i++) data.set(shadows.cascades[i]!.matrix, 48 + i * 16);
    for (let i = 0; i < shadows.spots.length; i++) data.set(shadows.spots[i]!.matrix, 112 + i * 16);
    const o = 176;
    const eye = camera.position ?? ZERO;
    data[o] = eye.x; data[o + 1] = eye.y; data[o + 2] = eye.z; data[o + 3] = 0;
    const sun = frame.sun;
    const dir = normalized(sun.direction);
    data[o + 4] = dir[0]!; data[o + 5] = dir[1]!; data[o + 6] = dir[2]!; data[o + 7] = sun.intensity ?? 1;
    const sc = sun.color ?? WHITE;
    data[o + 8] = sc[0]!; data[o + 9] = sc[1]!; data[o + 10] = sc[2]!; data[o + 11] = 0;
    const ambient = frame.ambient;
    data[o + 12] = ambient.sky[0]!; data[o + 13] = ambient.sky[1]!; data[o + 14] = ambient.sky[2]!; data[o + 15] = ambient.intensity ?? 1;
    data[o + 16] = ambient.ground[0]!; data[o + 17] = ambient.ground[1]!; data[o + 18] = ambient.ground[2]!; data[o + 19] = 0;
    const fog = frame.fog;
    data[o + 20] = fog.color[0]!; data[o + 21] = fog.color[1]!; data[o + 22] = fog.color[2]!; data[o + 23] = fog.density ?? 0;
    data[o + 24] = frame.exposure ?? 1;
    data[o + 25] = this.environmentTexture ? 1 : 0;
    data[o + 26] = frame.environment?.intensity ?? 1;
    data[o + 27] = 0;
    data[o + 28] = Math.min(frame.lights?.length ?? 0, MAX_LIGHTS);
    data[o + 29] = frame.bloom?.threshold ?? 1;
    // Zero when the stage is off: the composite mixes toward its bloom
    // texture by this share, and with the passes skipped that texture is
    // the black stand-in — a share of black would dim the frame.
    data[o + 30] = this.#effectsInUse.bloom ? (frame.bloom?.intensity ?? 0) : 0;
    data[o + 31] = this.environment!.prefilteredMips - 1;
    const q = SHADOW_QUALITY[this.shadowQuality];
    for (let i = 0; i < 4; i++) {
      data[o + 32 + i] = shadows.cascades[i]?.split ?? 0;
      data[o + 40 + i] = shadows.cascades[i]?.radius ?? 1;
    }
    data[o + 36] = shadows.cascades.length;
    data[o + 37] = 1 / q.sunSize;
    data[o + 38] = 1 / q.spotSize;
    data[o + 39] = frame.shadow.normalOffset ?? 1.5;
    data[o + 44] = frame.shadow.bias ?? 0.03;
    // y: how far the cascades reach back toward the sun, for the depth bias.
    data[o + 45] = Math.min(camera.far ?? 500, frame.shadow.distance);
    // The point-cube depth bias scales with the texel: a quarter-size
    // map on medium needs twice the slack of high's half-size one.
    data[o + 46] = 0.0015 * (512 / q.pointSize);
    // One texel of a cube face, for the cube lookup's filter taps.
    data[o + 47] = 1 / q.pointSize;

    const post = frame.post ?? {};
    const p = FRAME_OFFSETS.post;
    const now = this.frameNow;
    const dt = this.frameDt;
    data[p] = view.post.historyValid ? (post.taa?.blend ?? 0.1) : 1;
    data[p + 1] = post.ao?.radius ?? 0.8;
    data[p + 2] = post.ao?.intensity ?? 1;
    data[p + 3] = this.#effectsInUse.ao && (post.ao?.intensity ?? 0) > 0 ? 1 : 0;
    data[p + 4] = post.dof?.focus ?? 0;
    data[p + 5] = post.dof?.focalLength ?? 50;
    data[p + 6] = post.dof?.maxBlur ?? 16;
    data[p + 7] = post.dof?.focus != null ? 1 : 0;
    data[p + 24] = post.dof?.fStop ?? 2.8;
    // Half a mip sharper on material lookups while TAA jitters; the
    // temporal filter averages the detail back to par instead of blurring.
    data[p + 25] = this.#effectsInUse.taa ? -0.5 : 0;
    const wind = frame.wind ?? {};
    const [wx, wz] = wind.direction ?? [1, 0];
    const wl = Math.hypot(wx!, wz!) || 1;
    data[p + 28] = (wx! / wl) * (wind.strength ?? 0);
    data[p + 29] = (wz! / wl) * (wind.strength ?? 0);
    data[p + 30] = wind.gust ?? 0.5;
    // The level fade's dither moves each frame under TAA, which averages it
    // into a blend; without TAA a moving pattern would only flicker.
    data[p + 31] = this.#effectsInUse.taa ? ((this.frameCounter % 8) * 0.618034) % 1 : 0;
    data[p + 8] = post.motionBlur?.strength ?? 0;
    data[p + 9] = this.#effectsInUse.film ? (post.vignette ?? 0) : 0;
    data[p + 10] = this.#effectsInUse.film ? (post.grain ?? 0) : 0;
    data[p + 11] = now / 1000;
    data[p + 12] = this.#effectsInUse.autoExposure && post.autoExposure?.enabled ? 1 : 0;
    data[p + 13] = post.autoExposure?.key ?? 0.18;
    data[p + 14] = post.autoExposure?.min ?? 0.25;
    data[p + 15] = post.autoExposure?.max ?? 4;
    data[p + 16] = post.grade?.saturation ?? 1;
    data[p + 17] = post.grade?.contrast ?? 1;
    data[p + 18] = post.grade?.temperature ?? 0;
    data[p + 19] = post.grade?.lut ? 1 : 0;
    data[p + 20] = post.autoExposure?.speed ?? 1.5;
    data[p + 21] = dt;
    data[p + 22] = this.#effectsInUse.taa ? 1 : 0;
    data[p + 23] = this.#effectsInUse.motionBlur ? 1 : 0;
    const l = FRAME_OFFSETS.lens;
    const tanY = Math.tan((camera.fov ?? Math.PI / 3) / 2);
    data[l] = tanY * (camera.aspect ?? 16 / 9); data[l + 1] = tanY; data[l + 2] = camera.near ?? 0.1; data[l + 3] = camera.far ?? 500;
    const j = FRAME_OFFSETS.jitter;
    data[j] = jx; data[j + 1] = jy; data[j + 2] = view.worldWidth; data[j + 3] = view.worldHeight;
    data.set(view.previousValid ? view.previousViewProjection : vp, FRAME_OFFSETS.previousViewProjection);
    this.#write(this.frameUniform!, 0, data);
  }

  /**
   * Fit the frame's shadow maps: the sun's cascades over slices of the view
   * frustum out to `shadow.distance`, and a perspective map for each of the
   * nearest shadowed spot lights. Returns the matrices and the passes to
   * draw; the cull pass decides each pass's casters against its planes.
   */
  #planShadows(frame: Frame3D): ShadowPlan {
    const none = { cascades: [], spots: [], passes: [] };
    const q = SHADOW_QUALITY[this.shadowQuality];
    const camera = frame.camera;
    if (frame.shadow.enabled === false || !camera.view || (!q.cascades && !q.spots)) return none;

    const cascades: ShadowPlan['cascades'] = [];
    const passes: ShadowPass3D[] = [];
    if (q.cascades) {
      const near = camera.near;
      const far = Math.min(camera.far, frame.shadow.distance);
      const dir = normalized(frame.sun.direction);
      const inverseView = mat4.invert(camera.view, this.cascadeScratch.lightBasis);
      const tanY = Math.tan(camera.fov / 2);
      const tanX = tanY * camera.aspect;
      const up = Math.abs(dir[1]!) > 0.99 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
      // A light-space basis at the origin, so cascade centres can be snapped
      // to the map's texel grid in it; what the map sees then only ever
      // moves by whole texels, and shadow edges do not swim.
      const basis = mat4.lookAt(ZERO, { x: dir[0]!, y: dir[1]!, z: dir[2]! }, up);
      let start = near;
      for (let i = 0; i < q.cascades; i++) {
        const t = (i + 1) / q.cascades;
        const linear = near + (far - near) * t;
        const log = near * Math.pow(far / near, t);
        const end = CASCADE_LAMBDA * log + (1 - CASCADE_LAMBDA) * linear;
        // The slice's bounding sphere, in view space then world.
        const corners = [];
        for (const d of [start, end]) {
          for (const sx of [-1, 1]) for (const sy of [-1, 1]) corners.push({ x: sx * tanX * d, y: sy * tanY * d, z: -d });
        }
        const centre = { x: 0, y: 0, z: -(start + end) / 2 };
        let radius = 0;
        for (const c of corners) radius = Math.max(radius, Math.hypot(c.x - centre.x, c.y - centre.y, c.z - centre.z));
        const world = mat4.transformPoint(inverseView, centre);
        // Snap in light space.
        const texel = (radius * 2) / q.sunSize;
        const ls = mat4.transformPoint(basis, world);
        ls.x = Math.round(ls.x / texel) * texel;
        ls.y = Math.round(ls.y / texel) * texel;
        const snapped = mat4.transformPoint(mat4.invert(basis), ls);
        // The box reaches back toward the sun by the shadow distance, not
        // by its own radius: the nearest cascade is a metre or two across,
        // and a tree twenty metres up-sun still casts into it.
        const back = Math.max(radius * 2, far);
        const eye = { x: snapped.x - dir[0]! * back, y: snapped.y - dir[1]! * back, z: snapped.z - dir[2]! * back };
        const view = mat4.lookAt(eye, snapped, up);
        const projection = mat4.orthographic(-radius, radius, -radius, radius, 0.01, back + radius * 2);
        const matrix = mat4.multiply(projection, view);
        cascades.push({ matrix, split: end, radius });
        // A caster reaches a cascade from up to the shadow distance beyond it, toward the sun.
        passes.push({ kind: 'sun', view: this.sunShadowLayers[i]!, matrix, reach: far * 2, halfWidth: radius });
        start = end;
      }
    }

    // Shadowed lights rank by how much light they put on the camera —
    // intensity through the inverse-square falloff, the falloff the shader
    // applies — never by distance alone. Distance to the light's centre
    // handed the maps to whichever pole stood nearest, and distance to its
    // sphere of influence tied every lamp the camera stood inside at zero,
    // so in a yard of overlapping lamps the maps went to arbitrary ones
    // and stayed there. This never ties, and grows as a lamp is walked
    // toward, which is when its shadows fill the view.
    const eye = camera.position!;
    const distance = (light: Light3D) => Math.hypot(light.position.x - eye.x, light.position.y - eye.y, light.position.z - eye.z);
    const importance = (light: Light3D, d: number) => (light.intensity ?? 10) / Math.max(d * d, 1);
    // A light whose range ends more than the shadow distance away is out
    // of the running altogether.
    const tooFar = (light: Light3D, d: number) => d - (light.range ?? 10) > frame.shadow.distance;
    const spots: ShadowPlan['spots'] = [];
    if (q.spots) {
      const candidates: { light: Light3D; index: number; w: number }[] = [];
      frame.lightInfo.forEach((light, index) => {
        if (light.type !== 'spot' || light.shadow === false) return;
        const d = distance(light);
        if (tooFar(light, d)) return;
        candidates.push({ light, index, w: importance(light, d) });
      });
      candidates.sort((a, b) => b.w - a.w);
      for (const { light, index } of candidates.slice(0, q.spots)) {
        const p = light.position;
        const dir = normalized([light.direction?.x ?? 0, light.direction?.y ?? -1, light.direction?.z ?? 0]);
        const up = Math.abs(dir[1]!) > 0.99 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
        const range = light.range ?? 10;
        const view = mat4.lookAt(p, { x: p.x + dir[0]!, y: p.y + dir[1]!, z: p.z + dir[2]! }, up);
        const fov = Math.min(Math.PI * 0.95, 2 * (light.outerCone ?? 0.6) + 0.1);
        const projection = mat4.perspective(fov, 1, 0.05, range);
        const matrix = mat4.multiply(projection, view);
        const layer = spots.length;
        spots.push({ matrix, index });
        frame.lights[index]![14] = layer + 1;
        passes.push({ kind: 'spot', view: this.spotShadowLayers[layer]!, matrix, reach: distanceFrom(camera, p) + range, sphere: { x: p.x, y: p.y, z: p.z, r: range } });
      }
    }

    // Point lights, six faces each. The shader needs no matrices back:
    // every face shares this frustum, so it rebuilds the depth a face
    // wrote from the distance along the direction's dominant axis.
    //
    // Two things keep the cost down. The slots are *sticky*: an orbit
    // camera swings the eye around, which flips the distance ranking of
    // similar lamps every few frames, and naively re-ranking would hand
    // the cubes back and forth — each handover a redraw, and each one
    // visible. An incumbent keeps its cube until a challenger is clearly
    // closer. And a cube is only *redrawn* when what casts into it could
    // have changed: the light moved, a casting instance within range
    // moved, or something skinned is in range. A yard of static lamps
    // over static crates costs its six passes once, not per frame.
    const points: { index: number; range: number }[] = [];
    if (q.points) {
      const candidates: { light: Light3D; index: number; w: number; key: string }[] = [];
      frame.lightInfo.forEach((light, index) => {
        if ((light.type ?? 'point') !== 'point' || light.shadow === false) return;
        const d = distance(light);
        if (tooFar(light, d)) return;
        candidates.push({ light, index, w: importance(light, d), key: lightKey(light) });
      });
      candidates.sort((a, b) => b.w - a.w);

      // Incumbents first, then the strongest challengers into free slots;
      // a challenger evicts only when it is clearly stronger — half again
      // the weakest incumbent — so an orbiting camera does not trade
      // cubes between near-equal lamps every few frames.
      const slots: ({ light: Light3D; index: number; w: number; key: string } | null)[] = new Array(q.points).fill(null);
      const taken = new Set();
      this.pointShadowCache.forEach((cached, slot) => {
        if (slot >= q.points || !cached) return;
        const incumbent = candidates.find((c) => c.key === cached.key);
        if (incumbent) { slots[slot] = incumbent; taken.add(incumbent); }
      });
      for (const challenger of candidates) {
        if (taken.has(challenger)) continue;
        const free = slots.indexOf(null);
        if (free >= 0) { slots[free] = challenger; taken.add(challenger); continue; }
        let worst = -1;
        for (let i = 0; i < slots.length; i++) {
          if (worst < 0 || slots[i]!.w < slots[worst]!.w) worst = i;
        }
        if (challenger.w > slots[worst]!.w * 1.5) {
          slots[worst] = challenger;
          taken.add(challenger);
        }
      }

      // A shadow fades as its lamp nears the strongest one left without a
      // cube, and is gone by the time that one could take its cube: a lamp
      // that lost its shadow at once lit straight through walls from then on.
      const outside = candidates.find((c) => !taken.has(c))?.w ?? 0;
      const fadeFor = (w: number) => (outside > 0 ? smoothstep(outside, outside * POINT_SHADOW_FADE, w) : 1);
      const dt = this.frameDt;
      const candidateKeys = new Set(candidates.map((c) => c.key));
      slots.forEach((candidate, cube) => {
        if (!candidate) return;
        const { light, index, key } = candidate;
        const p = light.position;
        const range = light.range ?? 10;
        const casters = castersNear(frame, p, range);
        const previous = this.pointShadowCache[cube];
        const cached = previous?.key === key ? previous : null;
        // Every change eases over a quarter second. A cube taken from a lamp
        // that is still here starts at nothing for its new one; a slot that
        // held nothing, or whose old lamp is gone, starts where it should be.
        const evicted = !cached && previous && candidateKeys.has(previous.key);
        const target = fadeFor(candidate.w);
        const from = cached ? cached.strength ?? 1 : evicted ? 0 : target;
        const step = dt / POINT_SHADOW_EASE_SECONDS;
        const strength = from + Math.max(-step, Math.min(step, target - from));
        let projection = null;
        CUBE_FACES.forEach((face, i) => {
          const stale = !cached || cached.hashes[i] !== casters.hashes[i] || (casters.dirty & (1 << i));
          if (!stale) return;
          projection ??= mat4.perspective(Math.PI / 2, 1, POINT_SHADOW_NEAR, range);
          passes.push({ kind: 'point', view: this.pointShadowFaces[cube * 6 + i]!, matrix: mat4.multiply(projection, cubeFaceView(face, p)), reach: distanceFrom(camera, p) + range, sphere: { x: p.x, y: p.y, z: p.z, r: range } });
        });
        this.pointShadowCache[cube] = { key, hashes: casters.hashes, strength };
        points.push({ index, range });
        // The integer names the cube; the fraction carries the strength
        // (times a half, so a full-strength cube still truncates to it).
        frame.lights[index]![15] = cube + 1 + strength * 0.5;
      });
    }
    return { cascades, spots, points, passes };
  }

  /**
   * The pixels of the frame just drawn, top-left origin, as RGBA whatever the
   * canvas format (BGRA is swizzled). For tests and tooling: it stalls on
   * the GPU and must be called in the same task as `render`, before the
   * canvas texture is presented.
   * `view` is a view from `createView`; the primary by default.
   */
  async readPixels(view: View3D | null = null): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
    const texture = view ? view.currentTexture : this.currentTexture;
    if (!texture) throw new Error('WebGPURenderer.readPixels: nothing has been rendered this task');
    const { width, height } = texture;
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = this.memory.buffer(this.device!, 'buffers', {
      label: 'readback', size: bytesPerRow * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const encoder = this.device!.createCommandEncoder({ label: 'readback' });
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, { width, height });
    this.device!.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const rows = new Uint8Array(buffer.getMappedRange());
    const data = new Uint8ClampedArray(width * height * 4);
    const bgra = this.format!.startsWith('bgra');
    for (let y = 0; y < height; y++) {
      const row = rows.subarray(y * bytesPerRow, y * bytesPerRow + width * 4);
      const out = y * width * 4;
      if (!bgra) { data.set(row, out); continue; }
      for (let x = 0; x < width * 4; x += 4) {
        data[out + x] = row[x + 2]!; data[out + x + 1] = row[x + 1]!;
        data[out + x + 2] = row[x]!; data[out + x + 3] = row[x + 3]!;
      }
    }
    buffer.unmap();
    buffer.destroy();
    return { width, height, data };
  }

  // The 2D world pass is not how this renderer is driven; the engine calls
  // `render` instead. These exist so an engine path written for 2D does
  // not explode on the way to the one that is not.
  override beginFrame() { super.beginFrame(); }
  override endFrame() {}
  override applyCamera() {}

  override setCursor(style: string): void {
    if (this.canvas) this.canvas.style.cursor = style;
  }
}

/** The main pass's colour targets, in attachment order; `PostPass.attachments` resolves them. */
const MAIN_TARGETS: readonly { label: string; format: GPUTextureFormat }[] = Object.freeze([
  { label: 'direct', format: HDR_FORMAT },
  { label: 'indirect', format: HDR_FORMAT },
  { label: 'normal depth', format: HDR_FORMAT },
  { label: 'velocity', format: 'rg16float' }
]);

/**
 * The six faces of a shadow cube, in layer order: +x, -x, +y, -y, +z,
 * -z, each as the full view basis (right, up, forward) the sampler
 * demands — derived from the cube-map sampling equations with WebGPU's
 * top-left framebuffer origin, not taken from a table written for
 * OpenGL's bottom-left one.
 *
 * Every one of these bases is LEFT-handed (right x up = +forward): a
 * cube map is sampled from inside looking out, so a face rendered with
 * an ordinary right-handed lookAt comes out mirrored in exactly one
 * axis. Which axis depends on the up chosen, which is why a wrong set
 * can pass a test that only probes along the face's own axes — a
 * left-right mirror maps an on-axis shadow onto itself and shows up
 * only off-axis, as a shadow on the wrong side of the lamp. The view
 * matrices are built from these bases directly; `mat4.lookAt` cannot
 * produce them, and the winding flip they cause is harmless because the
 * shadow pipeline culls nothing.
 */
const CUBE_FACES = Object.freeze([
  { f: [1, 0, 0], r: [0, 0, -1], u: [0, 1, 0] },
  { f: [-1, 0, 0], r: [0, 0, 1], u: [0, 1, 0] },
  { f: [0, 1, 0], r: [1, 0, 0], u: [0, 0, -1] },
  { f: [0, -1, 0], r: [1, 0, 0], u: [0, 0, 1] },
  { f: [0, 0, 1], r: [1, 0, 0], u: [0, 1, 0] },
  { f: [0, 0, -1], r: [-1, 0, 0], u: [0, 1, 0] }
]);

/** The world-to-view matrix for a cube face at `eye`, from its basis. */
function cubeFaceView({ f, r, u }: { f: number[]; r: number[]; u: number[] }, eye: { x: number; y: number; z: number }) {
  const dot = (a: number[]) => a[0]! * eye.x + a[1]! * eye.y + a[2]! * eye.z;
  return new Float32Array([
    r[0]!, u[0]!, -f[0]!, 0,
    r[1]!, u[1]!, -f[1]!, 0,
    r[2]!, u[2]!, -f[2]!, 0,
    -dot(r), -dot(u), dot(f), 1
  ]);
}

/** What identifies a light for the shadow-cube cache: where it is and how far it reaches. */
const lightKey = (light: Light3D) => {
  const p = light.position;
  return `${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)},${(light.range ?? 10).toFixed(2)}`;
};

/** Stable small ids for static batches, so the cache hash can name them. */
const batchIds = new WeakMap<StaticBatch, number>();
let nextBatchId = 1;
const batchId = (batch: StaticBatch) => {
  let id = batchIds.get(batch);
  if (!id) batchIds.set(batch, id = nextBatchId++);
  return id;
};

/**
 * The faces of a light's cube a caster sphere could show in, by testing
 * it against each face's four diagonal frustum planes (all six faces
 * share the light as their apex). Conservative: touching counts.
 * `x, y, z` is the sphere centre relative to the light; `slack` the
 * sphere radius times sqrt(2), the plane distance scale. Returns a
 * six-bit mask, bit i for `CUBE_FACES[i]`.
 */
function facesTouched(x: number, y: number, z: number, slack: number): number {
  let mask = 0;
  const towards = (a: number, u: number, v: number) => a - u > -slack && a + u > -slack && a - v > -slack && a + v > -slack;
  if (towards(x, y, z)) mask |= 1;
  if (towards(-x, y, z)) mask |= 2;
  if (towards(y, x, z)) mask |= 4;
  if (towards(-y, x, z)) mask |= 8;
  if (towards(z, x, y)) mask |= 16;
  if (towards(-z, x, y)) mask |= 32;
  return mask;
}

/**
 * A fingerprint, per cube face, of everything that could cast into it
 * and change between frames: every shadow-casting per-frame instance
 * whose sphere reaches the light (its whole record — a crate that
 * settles or a door that swings changes its matrix), folded into the
 * faces that see it. A skinned instance marks its faces dirty outright:
 * the pose lives in the joint buffer, where no record shows it moving.
 * Resident batches fold into every face by identity and version — they
 * are the scenery, and a different scene must not reuse a stale cube.
 *
 * Returns six hashes and a dirty-face mask.
 */
function castersNear(frame: Frame3D, position: { x: number; y: number; z: number }, range: number): { hashes: Int32Array; dirty: number } {
  const hashes = new Int32Array(6);
  let dirty = 0;
  const mix = (face: number, value: number) => { hashes[face] = Math.imul(hashes[face]! ^ value, 2654435761) | 0; };
  for (const entry of frame.entries()) {
    if (entry.material?.alphaMode === 'blend') continue;
    for (const record of entry.instances) {
      if (record[55]! < 0.5) continue;
      const dx = record[56]! - position.x;
      const dy = record[57]! - position.y;
      const dz = record[58]! - position.z;
      const radius = record[59];
      const reach = radius! + range;
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      const mask = facesTouched(dx, dy, dz, radius! * Math.SQRT2);
      if (record[53]! > 0.5) dirty |= mask;
      const bits = new Uint32Array(record.buffer, record.byteOffset, 60);
      for (let face = 0; face < 6; face++) {
        if (!(mask & (1 << face))) continue;
        for (let i = 0; i < 16; i++) mix(face, bits[i]!);
        for (let i = 56; i < 60; i++) mix(face, bits[i]!);
      }
    }
    for (const batch of entry.batches) {
      for (let face = 0; face < 6; face++) {
        mix(face, batchId(batch));
        mix(face, batch.version);
      }
    }
  }
  return { hashes, dirty };
}

/** A pass that may see every group: the camera's own. */
const NO_LIMITS: PassLimits = Object.freeze({ reach: Infinity, sphere: null });

function outdated(recorded: BundleEntry, skipped: number, binds: GPUBindGroup[]): RecordReason | null {
  if (recorded.binds.some((group, i) => group !== binds[i])) return 'bindings changed';
  return recorded.skipped === skipped ? null : 'skipped groups changed';
}

/**
 * Whether a pass can see nothing of a group: its level of detail starts
 * further from the camera than the pass's `reach`, or, for a light's
 * pass, its instances all stand outside the light's `sphere`.
 */
function outOfReach(group: LayoutGroup, { reach = Infinity, sphere = null }: PassLimits): boolean {
  if (group.near > reach) return true;
  if (!sphere) return false;
  const { min, max } = group.bounds;
  const dx = Math.max(min[0]! - sphere.x, 0, sphere.x - max[0]!);
  const dy = Math.max(min[1]! - sphere.y, 0, sphere.y - max[1]!);
  const dz = Math.max(min[2]! - sphere.z, 0, sphere.z - max[2]!);
  return dx * dx + dy * dy + dz * dz > sphere.r * sphere.r;
}

/**
 * The box every instance's bounding sphere in a group lies within. A
 * batch's is kept on the batch with its version, as its smallest radius is.
 */
function groupBounds(entry: Group): Bounds {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const grow = (data: Float32Array, o: number) => {
    const r = data[o + 59];
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k]!, data[o + 56 + k]! - r!); max[k] = Math.max(max[k]!, data[o + 56 + k]! + r!); }
  };
  for (const record of entry.instances) grow(record, 0);
  for (const batch of entry.batches) {
    if (batch.boundsVersion !== batch.version) {
      const b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      for (let i = 0; i < batch.count; i++) {
        const o = i * INSTANCE_FLOATS, r = batch.data[o + 59];
        for (let k = 0; k < 3; k++) { b.min[k] = Math.min(b.min[k]!, batch.data[o + 56 + k]! - r!); b.max[k] = Math.max(b.max[k]!, batch.data[o + 56 + k]! + r!); }
      }
      batch.bounds = b;
      batch.boundsVersion = batch.version;
    }
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k]!, batch.bounds!.min[k]!); max[k] = Math.max(max[k]!, batch.bounds!.max[k]!); }
  }
  return { min, max };
}

/** How far a point is from the camera's position. */
function distanceFrom(camera: RenderCamera | null, p: { x: number; y: number; z: number }): number {
  const c = camera?.position ?? ZERO;
  return Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z);
}

/**
 * The nearest camera distance at which a group draws anything: none of its
 * instances covers less of the view than its level's upper bound until it
 * is at least its own radius over that bound away. 0 for a group drawn at
 * every distance. A batch's smallest radius is kept on the batch, whose
 * records only change when its version does; a frame's own instances are
 * read each frame.
 */
function nearestDraw(entry: Group, tanY: number): number {
  const top = entry.lod?.[1];
  if (!Number.isFinite(top) || top! <= 0) return 0;
  const radius = minRadius(entry);
  return Number.isFinite(radius) ? radius / (top! * tanY) : 0;
}

/** A group's smallest instance radius; a batch keeps its own until its version changes. */
function minRadius(entry: Group): number {
  let radius = Infinity;
  for (const record of entry.instances) radius = Math.min(radius, record[59]!);
  for (const batch of entry.batches) {
    if (batch.minRadiusVersion !== batch.version) {
      let r = Infinity;
      for (let i = 0; i < batch.count; i++) r = Math.min(r, batch.data[i * INSTANCE_FLOATS + 59]!);
      batch.minRadius = r;
      batch.minRadiusVersion = batch.version;
    }
    radius = Math.min(radius, batch.minRadius!);
  }
  return radius;
}

/**
 * Where each pass's detail starts in the cull's parameters, after the
 * counts and the planes: one over a sun cascade's half-width, so an
 * instance's radius times it is its coverage of that map, or 0 for a pass
 * that takes the camera's level.
 */
const CULL_DETAIL = 4 + MAX_CULL_PASSES * 6 * 4;
/** Where the cull's fade is: its length, the switch distances' scale and the frame's time, after each pass's detail. */
const CULL_FADE = CULL_DETAIL + Math.ceil(MAX_CULL_PASSES / 4) * 4;
/** How long a camera view draws both levels of an instance that has crossed between them, dithering from one to the other. */
const LEVEL_FADE_SECONDS = 0.4;
/** The largest instance index a remap entry holds; its top byte is the fade. */
const REMAP_INDEX = 0xFFFFFF;
/** A camera view's slot for the instances that fade between two levels of detail. */
const fadingSlot = (layout: Layout, view: number) => layout.passCount + view;

/** The sides of the two grids a group's instances are binned into for `#hideEmptyGroups`, in metres: blocks of cells. */
const CELL_SIZE = 32;
const BLOCK_SIZE = 128;
/**
 * Floats per cell: its centres' box (min xyz, max xyz), smallest and
 * largest radius, 1 when one casts. A block is a cell over its cells,
 * followed by how many there are and then them.
 */
const CELL_FLOATS = 9;

/** Instance records binned by where they stand, so a group's reach is known finer than one box. */
function binCells(data: Float32Array, count: number): Float32Array {
  const blocks = new Map<string, { cell: number[]; cells: Map<string, number[]> }>();
  const grow = (cell: number[] | undefined, x: number, y: number, z: number, r: number, casts: boolean) => {
    cell ??= [x, y, z, x, y, z, r, r, 0];
    cell[0] = Math.min(cell[0]!, x); cell[1] = Math.min(cell[1]!, y); cell[2] = Math.min(cell[2]!, z);
    cell[3] = Math.max(cell[3]!, x); cell[4] = Math.max(cell[4]!, y); cell[5] = Math.max(cell[5]!, z);
    cell[6] = Math.min(cell[6]!, r); cell[7] = Math.max(cell[7]!, r);
    if (casts) cell[8] = 1;
    return cell;
  };
  const key = (x: number, y: number, z: number, size: number) => `${Math.floor(x / size)},${Math.floor(y / size)},${Math.floor(z / size)}`;
  for (let i = 0; i < count; i++) {
    const o = i * INSTANCE_FLOATS;
    const x = data[o + 56]!, y = data[o + 57]!, z = data[o + 58]!, r = data[o + 59]!, casts = data[o + 55]! >= 0.5;
    const blockKey = key(x, y, z, BLOCK_SIZE);
    let block = blocks.get(blockKey);
    if (!block) blocks.set(blockKey, block = { cell: grow(undefined, x, y, z, r, casts), cells: new Map() });
    else grow(block.cell, x, y, z, r, casts);
    const cellKey = key(x, y, z, CELL_SIZE);
    block.cells.set(cellKey, grow(block.cells.get(cellKey), x, y, z, r, casts));
  }
  const out: number[] = [];
  for (const { cell, cells } of blocks.values()) out.push(...cell, cells.size, ...[...cells.values()].flat());
  return Float32Array.from(out);
}

/** A group's cells: each batch's, kept on the batch until its version changes, and its own instances' this frame. */
function groupCells(entry: Group): Float32Array[] {
  const out: Float32Array[] = [];
  for (const batch of entry.batches) {
    if (batch.cellsVersion !== batch.version) {
      batch.cells = binCells(batch.data, batch.count);
      batch.cellsVersion = batch.version;
    }
    out.push(batch.cells!);
  }
  if (entry.instances.length) {
    const data = new Float32Array(entry.instances.length * INSTANCE_FLOATS);
    entry.instances.forEach((record, i) => data.set(record, i * INSTANCE_FLOATS));
    out.push(binCells(data, entry.instances.length));
  }
  return out;
}

/** A frame and a little more, which an instance may cross in before draw skipping looks: a fade's draws are kept that much longer. */
const FADE_MARGIN_SECONDS = 0.1;

/** A cell's coverage bounds and its radii, as `cellCoverage` leaves them: most, least, largest radius, smallest. */
const CELL_COVERAGE = new Float64Array(4);

/**
 * The most and the least of the view any instance in a cell covers: the
 * cull's `radius / (distance * tanY)`, with distance to the centre, which
 * lies in the cell's box, give or take `reach`.
 */
function cellCoverage(cells: Float32Array, o: number, x: number, y: number, z: number, tanY: number, out: Float64Array, reach = 0): void {
  const gx = Math.max(cells[o]! - x, 0, x - cells[o + 3]!);
  const gy = Math.max(cells[o + 1]! - y, 0, y - cells[o + 4]!);
  const gz = Math.max(cells[o + 2]! - z, 0, z - cells[o + 5]!);
  const fx = Math.max(x - cells[o]!, cells[o + 3]! - x);
  const fy = Math.max(y - cells[o + 1]!, cells[o + 4]! - y);
  const fz = Math.max(z - cells[o + 2]!, cells[o + 5]! - z);
  out[0] = cells[o + 7]! / (Math.max(Math.sqrt(gx * gx + gy * gy + gz * gz) - reach, 1e-3) * tanY);
  out[1] = cells[o + 6]! / (Math.max(Math.sqrt(fx * fx + fy * fy + fz * fz) + reach, 1e-3) * tanY);
  out[2] = cells[o + 7]!;
  out[3] = cells[o + 6]!;
}

/**
 * Whether an instance in a cell can be at a group's level of detail in a
 * pass, from `cellCoverage`, by the cull's rule: `detail` caps a sun
 * cascade's coverage. Kept a little loose, so rounding never hides a draw.
 */
function cellAtLevel(coverage: Float64Array, detail: number, low: number, high: number): boolean {
  const most = (detail > 0 ? Math.min(coverage[0]!, coverage[2]! * detail) : coverage[0]!) * 1.01;
  const least = (detail > 0 ? Math.min(coverage[1]!, coverage[3]! * detail) : coverage[1]!) * 0.99;
  return overlaps(most, least, low, high);
}

/** Whether a cell's coverages, from `cellCoverage`, reach either side of a boundary between two levels. */
function crosses(coverage: Float64Array, boundary: number): boolean {
  return boundary > 0 && boundary < Infinity && coverage[0]! * 1.01 >= boundary && coverage[1]! * 0.99 < boundary;
}

/** Whether coverages from `least` to `most` meet the range `from` to `to`. */
function overlaps(most: number, least: number, from: number, to: number): boolean {
  return from < to && most >= from && least < to;
}

/**
 * Whether every sphere in a cell is outside one of a pass's six normalised
 * planes, starting at `p`: the cull's own test, `dot(n, c) + w < -r`, for
 * the centre of the box that comes furthest along each plane's normal.
 */
function cellOutside(cells: Float32Array, o: number, planes: Float32Array, p: number): boolean {
  const radius = cells[o + 7]!;
  for (let k = 0; k < 6; k++) {
    const a = planes[p + k * 4]!, b = planes[p + k * 4 + 1]!, c = planes[p + k * 4 + 2]!, d = planes[p + k * 4 + 3]!;
    const x = cells[o + (a >= 0 ? 3 : 0)]!, y = cells[o + (b >= 0 ? 4 : 1)]!, z = cells[o + (c >= 0 ? 5 : 2)]!;
    if (a * x + b * y + c * z + d < -radius - 1e-4) return true;
  }
  return false;
}

/**
 * Premultiplied alpha over what is already there: the source has already
 * scaled what it covers with (see the mesh pass's output), and adds its
 * reflection whole.
 */
const ALPHA_BLEND: GPUBlendState = Object.freeze<GPUBlendState>({
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
});

/**
 * The same four attachments for a transparent draw: the two light
 * targets blend, and the normal-depth and velocity are left alone so
 * the geometry buffers keep describing the opaque surface behind the
 * glass. Ambient occlusion, depth of field and motion blur therefore
 * read the background through it, which is what makes the blend in the
 * resolve come out right.
 */
const TRANSPARENT_TARGETS: GPUColorTargetState[] = [
  { format: HDR_FORMAT, blend: ALPHA_BLEND },
  { format: HDR_FORMAT, blend: ALPHA_BLEND },
  { format: HDR_FORMAT, writeMask: 0 },
  { format: 'rg16float', writeMask: 0 }
];

/**
 * The mean of a group's instance bounding-sphere centres, for the
 * back-to-front order of the transparent pass. A static batch's centre
 * is computed once and kept on the batch, since its records never move.
 * Returns `[x, y, z]`.
 */
function groupCentroid(entry: Group): number[] {
  let x = 0, y = 0, z = 0, n = 0;
  for (const record of entry.instances) {
    x += record[56]!; y += record[57]!; z += record[58]!;
    n++;
  }
  for (const batch of entry.batches) {
    if (batch.centroidVersion !== batch.version) {
      let bx = 0, by = 0, bz = 0;
      for (let i = 0; i < batch.count; i++) {
        const o = i * INSTANCE_FLOATS;
        bx += batch.data[o + 56]!; by += batch.data[o + 57]!; bz += batch.data[o + 58]!;
      }
      const c = Math.max(1, batch.count);
      batch.centroid = [bx / c, by / c, bz / c];
      batch.centroidVersion = batch.version;
    }
    x += batch.centroid![0]! * batch.count;
    y += batch.centroid![1]! * batch.count;
    z += batch.centroid![2]! * batch.count;
    n += batch.count;
  }
  if (!n) return [0, 0, 0];
  return [x / n, y / n, z / n];
}

/** The i-th point of the Halton sequence in `base`, in [0, 1). */
function halton(i: number, base: number): number {
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
/** One `drawIndexedIndirect` record: five 32-bit values. */
const ARGS_BYTES = 20;
const ZERO = { x: 0, y: 0, z: 0 };
const WHITE = [1, 1, 1] as const;

function smoothstep(from: number, to: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function normalized([x, y, z]: readonly number[] | number[]): number[] {
  const len = Math.hypot(x!, y!, z!) || 1;
  return [x! / len, y! / len, z! / len];
}

const MESH_FEATURES = shaderFeatures(MESH_SHADER);
const meshFeatures = (off: readonly string[]) => off.filter((name) => MESH_FEATURES.includes(name));

/** Every mesh pipeline of one shader variant. */
interface MeshPipelineSet {
  /** Indexed by skinned (0/1) then double-sided (0/1). */
  opaque: GPURenderPipeline[][];
  /** The same with the dither, for the instances fading between two levels of detail. */
  fading: GPURenderPipeline[][];
  /** The same for `mask` materials, with the alpha test and the dither. */
  cutout: GPURenderPipeline[][];
  transparent: GPURenderPipeline[][];
  /** The back faces of two-sided blended meshes, by skinned. */
  back: GPURenderPipeline[];
}
