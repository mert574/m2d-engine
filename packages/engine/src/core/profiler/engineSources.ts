import type { Profiler } from './profiler.ts';

export type EngineZones = ReturnType<typeof engineZones>;
export type EngineCounters = ReturnType<typeof engineCounters>;

/** The zones of the frame loop and the scene. A renderer registers its own. */
export function engineZones(profiler: Profiler) {
  return {
    resize: profiler.zone('resize'),
    input: profiler.zone('input'),
    clear: profiler.zone('clear'),
    gpuTimers: profiler.zone('GPU timers'),
    loadingScreen: profiler.zone('loading screen'),

    simulation: profiler.zone('simulation'),
    tick: profiler.zone('tick'),
    tickInput: profiler.zone('tick input'),
    network: profiler.zone('network'),
    intents: profiler.zone('intents'),
    navigation: profiler.zone('navigation'),
    tickEntities: profiler.zone('tick entities'),
    rules: profiler.zone('rules'),
    tickHook: profiler.zone('tick hook'),
    physics: profiler.zone('physics'),

    events: profiler.zone('events'),
    camera: profiler.zone('camera'),
    updateEntities: profiler.zone('update entities'),
    updateHook: profiler.zone('update hook'),
    updateUI: profiler.zone('update UI'),

    drawWorld: profiler.zone('draw world'),
    sortEntities: profiler.zone('sort entities'),
    drawEntities: profiler.zone('draw entities'),
    drawHooks: profiler.zone('draw hooks'),
    streamModels: profiler.zone('stream models'),
    fillFrame: profiler.zone('fill frame'),
    drawUI: profiler.zone('draw UI'),
    drawOverlays: profiler.zone('draw overlays')
  };
}

export function engineCounters(profiler: Profiler) {
  return {
    modelsStreamedIn: profiler.counter('models streamed in'),
    modelsStreamedOut: profiler.counter('models streamed out')
  };
}
