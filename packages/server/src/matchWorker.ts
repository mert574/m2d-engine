/**
 * One match, in its own worker thread.
 *
 * The worker owns the headless game and everything that touches it: each
 * player's input gate and intent queue, their replicator, the tick loop.
 * The main thread owns the sockets and talks to this worker in messages
 * (see messages.ts), so a match that throws, loops or runs out of memory
 * takes down its own thread and nothing else.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { initPhysics } from 'm2d-engine/physics';
import { M2D } from 'm2d-engine';
import { InputGate, ViolationMeter, IntentQueue, Replicator, StateFrame } from 'm2d-engine/net';
import { profileReport } from 'm2d-engine';
import type { Player, ProfiledFrame, ProfilerLevel } from 'm2d-engine';
import type { ServerTick } from 'm2d-engine/net';
import type { ServerMessage, StateMessage } from 'm2d-engine/net';
import { CLOSE, isRecord } from './protocol.ts';
import type { Match } from './match.ts';
import type { FromWorker, MatchWorkerData, ToWorker } from './messages.ts';

const { module, matchId, debug } = workerData as MatchWorkerData;
const port = parentPort!;
const post = (message: FromWorker): void => port.postMessage(message);

/** Most ticks run in one wake-up; a longer stall drops the backlog. */
const MAX_CATCH_UP = 5;

const { default: match } = await import(module) as { default: Match };

await initPhysics({ dimensions: match.game.dimensions ?? 2 });
const game = new M2D(null, { ...match.game, headless: true });
await match.setup(game, { matchId });
game.setupCollisionHandlers();
// The scene's own player is the single-player one: online, every avatar
// belongs to someone, and each is made from that object as a player joins.
if (game.player) {
  game.removeEntity(game.player);
  game.player = null;
}

const tickRate = Math.round(1 / game.time.fixedTimestep);
const { profiler } = game;
const replicate = profiler.zone('replicate');
const lateness = profiler.counter('tick late', { unit: 'ms', note: 'how long after its time the tick began' });
/** With `debug`, every tick is recorded, at the level that times each class. */
const BASE_LEVEL: ProfilerLevel = debug ? 2 : 0;
profiler.level = BASE_LEVEL;
/** About twice a second, a watching player is sent the ticks since. */
const DEBUG_EVERY = Math.max(1, Math.round(tickRate / 2));
const BEAT_EVERY = Math.max(1, Math.round(tickRate / 4));

/** A player's connection state, beside the engine's `Player`. */
interface Seat {
  player: Player;
  meter: ViolationMeter;
  /** The gate and the replicator are made as the player connects. */
  gate: InputGate | null;
  replicator: Replicator | null;
  connected: boolean;
  /** The tick a dropped player is given up on. */
  leaveAt: number | null;
  /** The gate's counts as the client was last told them. */
  reported: { missed: number; late: number; early: number };
  /** Sent the match's tick profile; only with `debug`. */
  watching: boolean;
}

const seats = new Map<string, Seat>();

function sceneName(): string | null {
  const current = game.sceneManager.getCurrentScene();
  for (const [name, scene] of game.sceneManager.scenes) if (scene === current) return name;
  return null;
}

function welcome(seat: Seat): void {
  seat.replicator = new Replicator(game, seat.player, { interest: match.interest });
  post({
    type: 'send',
    pid: seat.player.id,
    message: {
      t: 'welcome', you: seat.player.id, tick: game.time.steps, tickRate,
      sendEvery: match.sendEvery,
      scene: sceneName(), signature: game.sceneSignature, full: seat.replicator.full(),
      ...(debug && { debug: true })
    }
  });
}

/**
 * How the gate has been finding a player's input since the last state
 * message: `[missed, late, early, margin]`, where `margin` is how many
 * ticks early the earliest message beat the tick it was for. The client
 * steers how far ahead it sends by it. Sent only when there is something to
 * say. See `NetClient.#steerLead`.
 */
function gateReport(seat: Seat): StateMessage['g'] {
  const gate = seat.gate!;
  const now = { missed: gate.missed, late: gate.counts.late, early: gate.counts.early };
  const was = seat.reported;
  const margin = gate.readMargin();
  const missed = now.missed - was.missed;
  const late = now.late - was.late;
  const early = now.early - was.early;
  seat.reported = now;
  return margin !== null || missed || late || early ? [missed, late, early, margin] : undefined;
}

/** A fresh gate and intent queue for a (re)connected player, on the meter they already have. */
function connect(seat: Seat): void {
  const player = seat.player;
  const gate = new InputGate(match.input, { meter: seat.meter, startTick: game.time.steps });
  seat.gate = gate;
  player.setSnapshotSource(() => gate.take(game.time.steps));
  if (game.players.intentSet) {
    // The client counts its sequence numbers from 1 again.
    player.intents = new IntentQueue(game.players.intentSet, {
      clock: () => game.time.steps, ticksPerSecond: tickRate, meter: seat.meter
    });
  }
  seat.connected = true;
  seat.leaveAt = null;
  seat.reported = { missed: 0, late: 0, early: 0 };
  welcome(seat);
}

function join(pid: string): void {
  const seat = seats.get(pid);
  if (seat) {
    connect(seat);
    return;
  }
  if (seats.size >= match.maxPlayers) {
    post({ type: 'kick', pid, code: CLOSE.full, reason: 'match full' });
    return;
  }
  const meter = new ViolationMeter();
  const player = game.players.add(pid, { meter });
  const fresh: Seat = { player, meter, gate: null, replicator: null, connected: false, leaveAt: null, reported: { missed: 0, late: 0, early: 0 }, watching: false };
  seats.set(pid, fresh);
  // An avatar from the scene's `world.player` object at a free spawn
  // point, before the match's own `join` sets up the rest of the player.
  game.sceneManager.getCurrentScene()?.spawnAvatar(player);
  match.join?.(game, player);
  // A match that replaced `player.state` dropped the choices they joined with; they are the player's.
  player.fillChoices();
  connect(fresh);
}

/** Gone for good: the match's `leave`, then the player. */
function remove(pid: string): void {
  const seat = seats.get(pid);
  if (!seat) return;
  seats.delete(pid);
  try {
    match.leave(game, seat.player);
  } finally {
    game.players.remove(pid);
  }
}

function kick(seat: Seat, code: number, reason: string): void {
  post({ type: 'kick', pid: seat.player.id, code, reason });
  remove(seat.player.id);
}

function receive(pid: string, kind: 'in' | 'do' | 'choose', payload: unknown): void {
  const seat = seats.get(pid);
  if (!seat?.connected) return;
  if (kind === 'in') {
    seat.gate!.submit(payload);
  } else if (kind === 'choose') {
    choose(seat, payload);
  } else if (seat.player.intents) {
    const filed = seat.player.intents.submit(payload);
    // Refused before it could run: answer now, if there is a seq to answer.
    const seq = (payload as { seq?: unknown } | null)?.seq;
    if (!filed.accepted && typeof seq === 'number' && Number.isSafeInteger(seq)) {
      seat.player.intents.results.push({ seq, ok: false, reason: filed.reason! });
    }
  }
  if (seat.meter.exceeded) kick(seat, CLOSE.violation, 'too many invalid messages');
}

/**
 * The player's choices as their client recorded them (the car, a
 * difficulty): each the match's game offers, and the match itself allows
 * at this moment, goes into their state, where the simulation reads it.
 * A message costs at most one violation, so a client built against an
 * older project is not kicked by the size of its message.
 */
let choiceHookBroken = false;
function choose(seat: Seat, payload: unknown): void {
  if (!isRecord(payload)) { seat.meter.record(game.time.steps); return; }
  let refused = false;
  for (const [name, sent] of Object.entries(payload)) {
    const value = game.choices.has(name) ? game.choices.values(name).find((offered) => offered === sent) : undefined;
    if (value === undefined) { refused = true; continue; }
    // The match says when: a car may be chosen in the lobby, not mid-race.
    // Its answer is a refusal if asking for it throws; one player's choice
    // does not end the match for everyone.
    let allowed = false;
    try {
      allowed = match.choose(game, seat.player, name, value) !== false;
    } catch (error) {
      // Said once: a hook that throws would otherwise say it per message.
      if (!choiceHookBroken) console.error(`m2d-server: a match's choose('${name}') threw; every choice is refused`, error);
      choiceHookBroken = true;
    }
    if (allowed) seat.player.state[name] = value;
  }
  if (refused) seat.meter.record(game.time.steps);
}

let stopped = false;
function end(reason: string): void {
  if (stopped) return;
  stopped = true;
  post({ type: 'ended', reason });
}

let lastScene = game.sceneManager.getCurrentScene();

/** A tick is one of the profiler's frames, begun `lateMs` after its time. */
function tick(lateMs: number): void {
  profiler.beginFrame();
  try {
    profiler.count(lateness, lateMs);
    simulate();
  } finally {
    profiler.endFrame();
    capturing?.tick();
  }
}

function simulate(): void {
  if (game.sceneManager.loading) return;
  const scene = game.sceneManager.getCurrentScene();
  if (scene !== lastScene) {
    // The match moved to another scene: everyone builds it afresh.
    lastScene = scene;
    for (const seat of seats.values()) if (seat.connected) welcome(seat);
  }
  game.step(1);
  if (game.entities.size > match.maxEntities) {
    end(`entity limit (${match.maxEntities}) passed`);
    return;
  }
  const tickNo = game.time.steps;
  for (const seat of [...seats.values()]) {
    if (!seat.connected && seat.leaveAt !== null && tickNo >= seat.leaveAt) remove(seat.player.id);
  }
  if (tickNo % match.sendEvery === 0) profiler.measure(replicate, sendState);
  if (debug && tickNo % DEBUG_EVERY === 0) sendDebug();
  // Four times a second: the watchdog's silence limit has to be longer than this.
  if (tickNo % BEAT_EVERY === 0) post({ type: 'beat', tick: tickNo, entities: game.entities.size, players: seats.size, recording: profiler.level > 0 });
}

function sendState(): void {
  // Taken once: every client is served from the same list, each keeping
  // the events its player can see. The tick's entity state is shared the
  // same way — it is the same state whoever is being told.
  const worldEvents = game.events.take();
  const frame = new StateFrame();
  for (const seat of seats.values()) {
    if (!seat.connected) continue;
    const message: ServerMessage & { t: 'state' } = { t: 'state', ...seat.replicator!.delta(worldEvents, frame) };
    const report = gateReport(seat);
    if (report) message.g = report;
    post({ type: 'send', pid: seat.player.id, message });
  }
}

/** The newest frame a watching player was told of. */
let debugSent = -1;
function sendDebug(): void {
  const watching = [...seats.values()].filter((seat) => seat.connected && seat.watching);
  if (!watching.length || capturing) return;
  // A capture or a full recorder freezes it; with debug on it records again.
  if (profiler.frozen) profiler.unfreeze();
  const snapshot = profiler.snapshot();
  const frames = snapshot.frames.filter(({ frame }) => frame > debugSent);
  if (!frames.length) return;
  debugSent = frames.at(-1)!.frame;
  const message = { t: 'debug' as const, ticks: frames.map(serverTick), report: profileReport({ ...snapshot, frames }) };
  for (const seat of watching) post({ type: 'send', pid: seat.player.id, message });
}

function serverTick(frame: ProfiledFrame): ServerTick {
  const zones: Record<string, number> = {};
  for (const { name, ms, depth } of frame.zones) if (depth === 0) zones[name] = round(ms);
  return { ms: round(frame.cpuMs), late: round(frame.counters['tick late'] ?? 0), zones };
}

const round = (ms: number) => Math.round(ms * 1000) / 1000;

/** Recording, off between captures as in the browser unless `debug` keeps it on. */
let capturing: { tick(): void } | null = null;
function capture(ticks: number, level: Exclude<ProfilerLevel, 0>): void {
  if (capturing) return;
  let left = ticks;
  profiler.level = 0;
  profiler.level = level;
  capturing = {
    tick() {
      if (--left > 0) return;
      profiler.freeze();
      post({ type: 'captured', snapshot: profiler.snapshot() });
      profiler.level = 0;
      profiler.level = BASE_LEVEL;
      capturing = null;
    }
  };
}

const step = game.time.fixedTimestep * 1000;
let origin = performance.now();
let done = 0;
function loop(): void {
  if (stopped) return;
  const owed = Math.floor((performance.now() - origin) / step) - done;
  const run = Math.min(owed, MAX_CATCH_UP);
  for (let i = 0; i < run && !stopped; i++) {
    tick(performance.now() - (origin + (done + 1) * step));
    done++;
  }
  if (owed > MAX_CATCH_UP) origin = performance.now() - done * step;
  const next = origin + (done + 1) * step - performance.now();
  setTimeout(loop, Math.max(0, next));
}

port.on('message', (message: ToWorker) => {
  switch (message.type) {
    case 'join': join(message.pid); break;
    case 'in':
    case 'do':
    case 'choose':
      receive(message.pid, message.type, message.m);
      break;
    case 'drop': {
      const seat = seats.get(message.pid);
      if (!seat) break;
      seat.connected = false;
      seat.leaveAt = game.time.steps + Math.round(match.reconnectSeconds * tickRate);
      if (match.reconnectSeconds === 0) remove(message.pid);
      break;
    }
    case 'capture': capture(message.ticks, message.level); break;
    case 'debug': {
      const seat = seats.get(message.pid);
      if (seat && debug) seat.watching = message.on;
      break;
    }
    // Called between ticks, so the thread never ends inside Rapier.
    case 'stop': process.exit(0);
  }
});

post({ type: 'ready' });
loop();
