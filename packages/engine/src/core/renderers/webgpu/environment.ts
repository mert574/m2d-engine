import { SKY_BAKE_SHADER, PREFILTER_SHADER, IRRADIANCE_SHADER, BRDF_LUT_SHADER } from './shaders/index.ts';
import type { Frame3D } from '../frame3d.ts';
import type { WebGPUSources } from './sources.ts';

/**
 * The lighting environment: the sky as a cubemap, prefiltered for
 * reflections and convolved for diffuse, plus the split-sum BRDF lookup.
 *
 * The sky is the renderer's own procedural one, baked from the frame's sun,
 * sky and fog settings, so the metal sphere reflects the same sky
 * the camera sees; an HDR panorama takes its place when the frame has one.
 * It is re-baked only when what it is made of changes. That is every frame
 * of a day/night transition, so the bake is one compute pass with a
 * dispatch for each mip, all six faces at once. The lookup table is built once.
 *
 * Sizes are small on purpose. Reflections of a smooth gradient need few
 * texels, and roughness blurs away the rest; the sun's own highlight comes
 * from the analytic light, not from here.
 */

/** A stable id per panorama object, so the bake key can name it. */
const environmentIds = new WeakMap<WeakKey, number>();
let nextEnvironmentId = 1;
function environmentId(image: WeakKey | null | undefined): number | 'none' {
  if (!image) return 'none';
  let id = environmentIds.get(image);
  if (!id) environmentIds.set(image, id = nextEnvironmentId++);
  return id;
}

/** A panorama is the whole sky, so the sun and the fog change nothing in it. */
function skyKey({ sun, ambient, fog, environment }: Frame3D): string {
  const intensity = environment?.intensity ?? 1;
  const made = environment?.image ? [intensity]
    : [...sun.direction, ...(sun.color ?? [1, 1, 1]), sun.intensity ?? 1, ...ambient.sky, ...fog.color];
  return `${environmentId(environment?.image)}|${made.map((value) => Math.round(value * 1000)).join(',')}`;
}

const SKY_SIZE = 128;
const PREFILTER_SIZE = 128;
const PREFILTER_MIPS = 6;
const IRRADIANCE_SIZE = 16;
const LUT_SIZE = 128;
const FORMAT = 'rgba16float';
const WORKGROUP = 8;

/** One mip of one texture. */
interface Dispatch {
  pipeline: GPUComputePipeline;
  group: GPUBindGroup;
  workgroups: number;
  layers: number;
}

interface DispatchOptions {
  target: GPUTexture;
  mip?: number;
  source?: GPUTextureView;
  roughness?: number;
  samples?: number;
  sourceMip?: number;
}

export class Environment {
  device: GPUDevice;
  sources: WebGPUSources;
  /** The settings of the last bake, so `update` re-bakes only on change. */
  key: string | null;
  prefilteredMips: number;
  bakeLayout: GPUBindGroupLayout;
  sampler: GPUSampler;
  sky: GPUTexture;
  skyView: GPUTextureView;
  prefiltered: GPUTexture;
  prefilteredView: GPUTextureView;
  irradiance: GPUTexture;
  irradianceView: GPUTextureView;
  lut: GPUTexture;
  lutView: GPUTextureView;
  dummy: GPUTexture;
  dummyView: GPUTextureView;
  bakeUniforms: GPUBuffer[] = [];
  /** In order: each reads what the ones before it wrote. */
  #environmentDispatches: Dispatch[];
  #lutDispatch: Dispatch;
  lutPending: boolean;

  /** `sceneLayout` — group 0: the frame uniform and storage arrays. */
  constructor(device: GPUDevice, sceneLayout: GPUBindGroupLayout, sources: WebGPUSources) {
    this.device = device;
    this.sources = sources;
    this.key = null;
    this.prefilteredMips = PREFILTER_MIPS;

    this.bakeLayout = device.createBindGroupLayout({
      label: 'bake',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: FORMAT, viewDimension: '2d-array' } }
      ]
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout, this.bakeLayout] });
    const pipeline = (code: string, label: string) => device.createComputePipeline({
      label, layout, compute: { module: device.createShaderModule({ code, label }), entryPoint: 'main' }
    });

    this.sampler = device.createSampler({
      label: 'environment', minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge'
    });

    const cube = (size: number, mips: number, label: string) => this.sources.memory.texture(device, 'textures', {
      label, size: { width: size, height: size, depthOrArrayLayers: 6 }, format: FORMAT, mipLevelCount: mips,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
    });
    const skyMips = 1 + Math.floor(Math.log2(SKY_SIZE));
    this.sky = cube(SKY_SIZE, skyMips, 'sky cube');
    this.skyView = this.sky.createView({ dimension: 'cube' });
    this.prefiltered = cube(PREFILTER_SIZE, PREFILTER_MIPS, 'prefiltered cube');
    this.prefilteredView = this.prefiltered.createView({ dimension: 'cube' });
    this.irradiance = cube(IRRADIANCE_SIZE, 1, 'irradiance cube');
    this.irradianceView = this.irradiance.createView({ dimension: 'cube' });
    this.lut = this.sources.memory.texture(device, 'textures', {
      label: 'brdf lut', size: { width: LUT_SIZE, height: LUT_SIZE }, format: FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
    });
    this.lutView = this.lut.createView();

    // A dispatch may not sample the texture it writes, even another mip of
    // it, so the sky bake and the LUT bind this instead.
    this.dummy = cube(1, 1, 'unused cube');
    this.dummyView = this.dummy.createView({ dimension: 'cube' });

    const skyPipeline = pipeline(SKY_BAKE_SHADER, 'sky bake');
    const prefilterPipeline = pipeline(PREFILTER_SHADER, 'prefilter');
    const irradiancePipeline = pipeline(IRRADIANCE_SHADER, 'irradiance');
    const mips = (count: number) => Array.from({ length: count }, (_, mip) => mip);
    this.#environmentDispatches = [
      ...mips(skyMips).map((mip) => this.#dispatch(skyPipeline, { target: this.sky, mip, sourceMip: mip })),
      // Roughness rises with the mip, sampling a blurrier sky for the wider lobes.
      ...mips(PREFILTER_MIPS).map((mip) => this.#dispatch(prefilterPipeline, {
        target: this.prefiltered, mip, source: this.skyView,
        roughness: mip / (PREFILTER_MIPS - 1), samples: 48, sourceMip: Math.min(skyMips - 1, mip + 1)
      })),
      this.#dispatch(irradiancePipeline, { target: this.irradiance, source: this.skyView, samples: 128, sourceMip: 3 })
    ];
    this.#lutDispatch = this.#dispatch(pipeline(BRDF_LUT_SHADER, 'brdf lut'), { target: this.lut, samples: 256 });
    this.lutPending = true;
  }

  #dispatch(
    pipeline: GPUComputePipeline,
    { target, mip = 0, source = this.dummyView, roughness = 0, samples = 0, sourceMip = 0 }: DispatchOptions
  ): Dispatch {
    const buffer = this.sources.memory.buffer(this.device, 'buffers', { label: 'bake', size: 16, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true });
    new Float32Array(buffer.getMappedRange()).set([roughness, samples, sourceMip]);
    buffer.unmap();
    this.sources.uploaded(buffer.size);
    this.bakeUniforms.push(buffer);
    const group = this.device.createBindGroup({
      layout: this.bakeLayout,
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: source },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: target.createView({ dimension: '2d-array', baseMipLevel: mip, mipLevelCount: 1 }) }
      ]
    });
    return { pipeline, group, workgroups: Math.ceil(Math.max(1, target.width >> mip) / WORKGROUP), layers: target.depthOrArrayLayers };
  }

  /**
   * Re-bake if what the sky is made of changed. Encodes into `encoder`,
   * ahead of the frame's own passes. Returns whether a bake happened.
   */
  get baked(): boolean {
    return this.key !== null;
  }

  update(encoder: GPUCommandEncoder, frame: Frame3D, sceneBindGroup: GPUBindGroup): boolean {
    const key = skyKey(frame);
    if (key === this.key) return false;
    this.key = key;

    const pass = encoder.beginComputePass({ label: 'environment bake', ...this.sources.gpu.pass('environment bake') });
    pass.setBindGroup(0, sceneBindGroup);
    for (const { pipeline, group, workgroups, layers } of [...(this.lutPending ? [this.#lutDispatch] : []), ...this.#environmentDispatches]) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(workgroups, workgroups, layers);
    }
    pass.end();
    this.lutPending = false;
    return true;
  }

  /**
   * Forget everything baked. For the renderer's submit-failure recovery:
   * a discarded submit throws away whatever bake it carried, while the
   * key and the LUT flag say the work is done — and nothing would ever
   * re-bake a black environment.
   */
  invalidate() {
    this.key = null;
    this.lutPending = true;
  }

  destroy() {
    for (const buffer of this.bakeUniforms) buffer.destroy();
    for (const texture of [this.sky, this.prefiltered, this.irradiance, this.lut, this.dummy]) texture.destroy();
  }
}
