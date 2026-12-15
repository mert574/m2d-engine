import type { Profiler } from '../profiler/profiler.ts';

/**
 * What a GPU allocation is for: images the game draws, vertices and
 * indices, targets a pass draws into, and every other buffer.
 */
export const MEMORY_KINDS = ['textures', 'geometry', 'render targets', 'buffers'] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];

export interface MemoryItem {
  kind: MemoryKind;
  label: string;
  bytes: number;
}

/**
 * The GPU memory a renderer holds, item by item. Sizes are what the
 * allocation asks for; a driver's padding and alignment are not counted.
 */
export class GpuMemory {
  #items = new Map<object, MemoryItem>();
  #parts: GpuMemory[] = [];
  #made = new Set<GPUTexture | GPUBuffer>();

  /** Records `item`, or replaces what it held before. */
  set(item: object, kind: MemoryKind, label: string, bytes: number): void {
    this.#items.set(item, { kind, label, bytes });
  }

  free(item: object): void {
    this.#items.delete(item);
  }

  /** Forgets every item of its own, as when the context that held them is lost. */
  clear(): void {
    this.#items.clear();
  }

  /** Counts another ledger's items as its own, such as a second context's. */
  include(part: GpuMemory): void {
    this.#parts.push(part);
  }

  /** Bytes held, by kind. */
  totals(): Record<MemoryKind, number> {
    const totals = Object.fromEntries(MEMORY_KINDS.map((kind) => [kind, 0])) as Record<MemoryKind, number>;
    for (const { kind, bytes } of this.#all()) totals[kind] += bytes;
    return totals;
  }

  get total(): number {
    let total = 0;
    for (const { bytes } of this.#all()) total += bytes;
    return total;
  }

  /** The `count` largest items, largest first. */
  largest(count = 10): MemoryItem[] {
    return [...this.#all()].sort((a, b) => b.bytes - a.bytes).slice(0, count);
  }

  /** One gauge per kind, read at each recorded frame. */
  attach(profiler: Profiler): void {
    for (const kind of MEMORY_KINDS) {
      profiler.gauge(`GPU memory: ${kind}`, () => this.#totalOf(kind), { unit: 'bytes' });
    }
  }

  #totalOf(kind: MemoryKind): number {
    let total = 0;
    for (const item of this.#all()) if (item.kind === kind) total += item.bytes;
    return total;
  }

  *#all(): Iterable<MemoryItem> {
    yield* this.#items.values();
    for (const part of this.#parts) yield* part.#all();
  }

  /** Creates a texture that this ledger records until it is destroyed. */
  texture(device: GPUDevice, kind: MemoryKind, descriptor: GPUTextureDescriptor): GPUTexture {
    const texture = device.createTexture(descriptor);
    const layers = texture.depthOrArrayLayers > 1 ? `x${texture.depthOrArrayLayers}` : '';
    this.set(texture, kind, `${descriptor.label ?? 'texture'} ${texture.width}x${texture.height}${layers}`, textureBytes(texture));
    this.#freeOnDestroy(texture);
    return texture;
  }

  /** Creates a buffer that this ledger records until it is destroyed. */
  buffer(device: GPUDevice, kind: MemoryKind, descriptor: GPUBufferDescriptor): GPUBuffer {
    const buffer = device.createBuffer(descriptor);
    this.set(buffer, kind, descriptor.label ?? 'buffer', buffer.size);
    this.#freeOnDestroy(buffer);
    return buffer;
  }

  /**
   * Destroys every texture and buffer it made that is still alive, such
   * as those a cache dropped without destroying. Returns how many.
   */
  destroyMade(): number {
    const left = [...this.#made];
    for (const resource of left) resource.destroy();
    return left.length;
  }

  #freeOnDestroy(resource: GPUTexture | GPUBuffer): void {
    this.#made.add(resource);
    const destroy = resource.destroy.bind(resource);
    resource.destroy = () => {
      this.free(resource);
      this.#made.delete(resource);
      destroy();
    };
  }
}

/** Every mip level of every layer and sample. */
export function textureBytes(texture: GPUTexture): number {
  const { block, bytes } = texelBlock(texture.format);
  const depth = texture.dimension === '3d' ? texture.depthOrArrayLayers : 1;
  const layers = texture.dimension === '3d' ? 1 : texture.depthOrArrayLayers;
  let total = 0;
  for (let level = 0; level < texture.mipLevelCount; level++) {
    const width = Math.ceil(Math.max(1, texture.width >> level) / block);
    const height = Math.ceil(Math.max(1, texture.height >> level) / block);
    total += width * height * Math.max(1, depth >> level) * bytes;
  }
  return total * layers * texture.sampleCount;
}

/** Block edge in texels and bytes per block; uncompressed formats are 1x1 blocks. */
function texelBlock(format: GPUTextureFormat): { block: number; bytes: number } {
  if (/^(bc[1-7]|etc2|eac|astc)/.test(format)) {
    const eightBytes = /^(bc1|bc4|etc2-rgb8|eac-r11)/.test(format);
    if (format.startsWith('astc') && !format.startsWith('astc-4x4')) {
      throw new Error(`GpuMemory: no size for '${format}'`);
    }
    return { block: 4, bytes: eightBytes ? 8 : 16 };
  }
  const bytes = TEXEL_BYTES[format];
  if (bytes === undefined) throw new Error(`GpuMemory: no size for '${format}'`);
  return { block: 1, bytes };
}

const TEXEL_BYTES: Partial<Record<GPUTextureFormat, number>> = {
  r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, stencil8: 1,
  r16float: 2, r16uint: 2, r16sint: 2, rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2, depth16unorm: 2,
  r32float: 4, r32uint: 4, r32sint: 4, rg16float: 4, rg16uint: 4, rg16sint: 4,
  rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4,
  bgra8unorm: 4, 'bgra8unorm-srgb': 4, rgb10a2unorm: 4, rgb10a2uint: 4, rg11b10ufloat: 4, rgb9e5ufloat: 4,
  depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4,
  rg32float: 8, rg32uint: 8, rg32sint: 8, rgba16float: 8, rgba16uint: 8, rgba16sint: 8, 'depth32float-stencil8': 8,
  rgba32float: 16, rgba32uint: 16, rgba32sint: 16
};

/** The totals by kind, then the largest items. */
export function memoryReport(memory: GpuMemory, count = 10): string[] {
  const totals = memory.totals();
  const width = Math.max(...MEMORY_KINDS.map((kind) => kind.length));
  return [
    `GPU memory ${megabytes(memory.total)}`,
    ...MEMORY_KINDS.map((kind) => `  ${kind.padEnd(width)} ${megabytes(totals[kind])}`),
    'Largest',
    ...memory.largest(count).map(({ kind, label, bytes }) => `  ${megabytes(bytes)}  ${label}, ${kind}`)
  ];
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
