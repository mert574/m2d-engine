// m2d-engine: the game, its scenes, entities and constraints, and the
// helpers game code reaches for. Every other area has its own entry
// (`m2d-engine/schema`, `/physics`, `/actors`, `/constraints`, `/ui`,
// `/renderers`, `/net`, `/nav`, `/quality`, `/testing`); nothing else
// in the package is public.
export { M2D } from './core/m2d.ts';
export type { GameCamera, GameRenderer, GameSwitch, GameView, M2DOptions, PrefabTemplate, ResolvedOptions, SpawnSpec } from './core/m2d.ts';
export { Entity } from './core/entity.ts';
export type { ActorBody, ActorOptions, ActorSprite, ConstraintNameMap } from './core/entity.ts';
export { Constraint, KEY_BINDINGS } from './core/constraint.ts';
export { Projectile } from './core/projectile.ts';
export type { ProjectileOptions } from './core/projectile.ts';
export { Scene } from './core/scene.ts';
export type { EntitySpec, PrefabPlacement, SceneConfig, SceneHooks, UIComponentElement, UIComponentFactory } from './core/scene.ts';
export type { SceneSource } from './core/sceneManager.ts';
export type { ChoiceSpec, ChoiceValue } from './core/choices.ts';
export type { Player } from './core/players.ts';
export { bootProject, projectOptions, combineSceneHooks } from './core/project.ts';
export type { GameDefinition, GameHooks, ProjectParts, SceneHooksByName } from './core/project.ts';
export { BUILTIN_ACTORS, BUILTIN_CONSTRAINTS, Registry } from './core/builtins.ts';
export type { ActorClass, ConstraintClass } from './core/builtins.ts';
export { Vec2, Vec3, Quat, Angle, DIRECTIONS_8 } from './core/math.ts';
export type { Vector2, Vector3, Quaternion, Direction8 } from './core/math.ts';
export { Rng, makeRng } from './core/rng.ts';
export { Timer, Time } from './core/time.ts';
export { Profiler } from './core/profiler/profiler.ts';
export type {
  CounterId, FreezeReason, GpuAsker, GpuFrame, GpuSpan, GpuTimes, ProfiledFrame, ProfiledRow, ProfiledSource, ProfiledZone, ProfilerLevel,
  ProfilerOptions, ProfilerUnit, ProfileSnapshot, TableId, ZoneId
} from './core/profiler/profiler.ts';
export { summarize, compareSamples } from './core/profiler/summary.ts';
export { averageProfile } from './core/profiler/averages.ts';
export { profileReport } from './core/profiler/report.ts';
export { GpuMemory, MEMORY_KINDS, memoryReport, textureBytes } from './core/renderers/gpuMemory.ts';
export type { MemoryItem, MemoryKind } from './core/renderers/gpuMemory.ts';
export type { AverageRow, AverageZone, ProfileAverages } from './core/profiler/averages.ts';
export { costReport, halfResolution, measureCosts } from './core/profiler/costs.ts';
export type { CostOptions, CostRow, CostSubject, CostTable } from './core/profiler/costs.ts';
export type { Comparison, Summary } from './core/profiler/summary.ts';
export { frameHint, hintText } from './core/profiler/hint.ts';
export { profileTrace } from './core/profiler/trace.ts';
export type { ProfileTrace, TraceEvent } from './core/profiler/trace.ts';
export type { FrameHint, FrameLimit } from './core/profiler/hint.ts';
export { Camera } from './core/camera.ts';
export type { CameraBounds } from './core/camera.ts';
export { Camera3D } from './core/camera3d.ts';
export { CameraControls, CONTROL_KEYS } from './core/cameraControls.ts';
export type { RoutedEvent } from './core/input/router.ts';
export { InputSnapshot } from './core/input/snapshot.ts';
export { keyLabel } from './core/input/actions.ts';
export { AssetDatabase, AssetManifestError } from './core/assets.ts';
export type { LoopHandle } from './core/soundManager.ts';
export type { SpriteSheet } from './core/spriteSheet.ts';
export { blendLook, cycleLook, advanceCycle } from './core/look.ts';
export { Quest } from './core/quest.ts';
export { Path } from './core/path.ts';
export { lineOfSight, canSee } from './core/senses.ts';
export { PARTICLE_KINDS, PARTICLE_DEFAULTS } from './core/particles.ts';
export { Animator3D } from './core/animator3d.ts';
export type { Command, CommandDefinition, CommandIO } from './core/console/commands.ts';
export type { CVarDefinition, CVarEntry, CVarValue } from './core/console/cvars.ts';
