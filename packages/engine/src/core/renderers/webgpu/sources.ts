import { GpuTimer } from './gpuTimer.ts';
import type { GpuMemory } from '../gpuMemory.ts';
import type { CounterId, Profiler, ZoneId } from '../../profiler/profiler.ts';

export const SHADOW_KINDS = ['sun', 'spot', 'point'] as const;
export type ShadowKind = typeof SHADOW_KINDS[number];

/**
 * Why a pass's draw list was recorded instead of replayed: the pass had none,
 * the scene's groups changed, the pass bound something else, other groups came
 * within its reach, the GPU refused a frame, or a switch changed the main
 * pass's targets.
 */
export const RECORD_REASONS = ['new pass', 'groups changed', 'bindings changed', 'skipped groups changed', 'frame discarded', 'targets changed'] as const;
export type RecordReason = typeof RECORD_REASONS[number];

/** What the WebGPU renderer tells the profiler. */
export class WebGPUSources {
  profiler!: Profiler;
  readonly memory: GpuMemory;
  readonly gpu: GpuTimer;
  planShadows!: ZoneId;
  upload!: ZoneId;
  layOutInstances!: ZoneId;
  encode!: ZoneId;
  submit!: ZoneId;
  shadowPasses!: Record<ShadowKind, CounterId>;
  drawListsRecorded!: Record<RecordReason, CounterId>;
  environmentBakes!: CounterId;
  #bytesUploaded!: CounterId;

  constructor(profiler: Profiler, memory: GpuMemory) {
    this.memory = memory;
    this.gpu = new GpuTimer(memory);
    this.attach(profiler);
  }

  attach(profiler: Profiler): void {
    this.profiler = profiler;
    this.planShadows = profiler.zone('plan shadows');
    this.upload = profiler.zone('upload');
    this.layOutInstances = profiler.zone('lay out instances');
    this.encode = profiler.zone('encode');
    this.submit = profiler.zone('submit');
    this.shadowPasses = profiler.countersFor(SHADOW_KINDS, (kind) => `${kind} shadow passes`);
    this.drawListsRecorded = profiler.countersFor(RECORD_REASONS, (reason) => `draw lists recorded: ${reason}`);
    this.environmentBakes = profiler.counter('environment bakes');
    this.#bytesUploaded = profiler.counter('bytes uploaded', { unit: 'bytes' });
  }

  uploaded(bytes: number): void {
    this.profiler.count(this.#bytesUploaded, bytes);
  }
}
