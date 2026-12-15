/**
 * The main thread's handle on one match: its worker, and which connection
 * is which player.
 *
 * The worker is started with a heap limit. A watchdog ends it when it stops
 * reporting in (an infinite loop in game code). When the worker exits for
 * any reason, every connection to the match is closed with `ended` and the
 * host reports itself finished; other matches are untouched.
 */

import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ProfileSnapshot } from 'm2d-engine';
import type { ServerMessage } from 'm2d-engine/net';
import { CLOSE } from './protocol.ts';
import type { FromWorker, MatchWorkerData, ToWorker } from './messages.ts';
import type { Connection } from './server.ts';

/** Beside this module: `.ts` in the source, `.js` in what is published. */
const WORKER = new URL(`./matchWorker${extname(import.meta.url)}`, import.meta.url);

/** How long a stopping worker gets to exit before it is terminated. */
const STOP_GRACE_MS = 2000;

export interface MatchHostOptions {
  /** URL of the match definition module. */
  module: string | URL;
  /** Heap limit for the worker. */
  memoryMb: number;
  /** Longest silence before the worker is ended. */
  watchdogMs: number;
  /** Record every tick and send the profile to players who ask. */
  debug?: boolean;
  onEnd(host: MatchHost): void;
  /** Deliver a message on a connection. */
  send(connection: Connection, message: ServerMessage): void;
  close(connection: Connection, code: number, reason: string): void;
}

/** What `capture` records. */
export interface CaptureOptions {
  /** Ticks recorded, 1 to 300; 300 by default. */
  ticks?: number;
  /** 2 also times each actor and constraint class; 1 by default. */
  level?: 1 | 2;
}

interface Capture {
  done: Promise<ProfileSnapshot>;
  resolve(snapshot: ProfileSnapshot): void;
  reject(error: Error): void;
}

/** The most ticks a match's recorder holds. */
const MAX_CAPTURE = 300;

/** What a match last reported of itself. */
export interface MatchStats {
  tick: number;
  entities: number;
  players: number;
  /** Whether the profiler is recording its ticks, as it does only during a capture. */
  recording: boolean;
}

export class MatchHost {
  id: string;
  send: MatchHostOptions['send'];
  close: MatchHostOptions['close'];
  onEnd: MatchHostOptions['onEnd'];
  /** By player id. */
  connections: Map<string, Connection>;
  ready: boolean;
  ended: boolean;
  /** Why it ended, once it has. */
  reason: string;
  /** Messages for a worker that is not ready yet. */
  queued: ToWorker[];
  /** When the worker last reported in, in ms. */
  lastBeat: number;
  stats: MatchStats;
  worker: Worker;
  /** Settles once the worker thread is gone. */
  exited: Promise<void>;
  watchdog: NodeJS.Timeout;
  #capture: Capture | null = null;

  constructor(id: string, { module, memoryMb, watchdogMs, debug = false, onEnd, send, close }: MatchHostOptions) {
    this.id = id;
    this.send = send;
    this.close = close;
    this.onEnd = onEnd;
    this.connections = new Map();
    this.ready = false;
    this.ended = false;
    this.reason = '';
    this.queued = [];
    this.lastBeat = Date.now();
    this.stats = { tick: 0, entities: 0, players: 0, recording: false };

    this.worker = new Worker(WORKER, {
      workerData: { module: String(module), matchId: id, debug } satisfies MatchWorkerData,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: Math.max(16, Math.round(memoryMb / 8)) },
      stdout: false,
      stderr: false
    });
    this.worker.on('message', (message: FromWorker) => this.#receive(message));
    this.worker.on('error', (error: Error) => this.#finish(`match error: ${error.message}`));
    this.exited = new Promise((resolve) => {
      this.worker.once('exit', (code) => {
        this.#finish(code === 0 ? 'match ended' : `match stopped (${code})`);
        resolve();
      });
    });
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastBeat > watchdogMs) {
        this.#finish('match stopped responding');
        this.worker.terminate();
      }
    }, Math.max(100, Math.round(watchdogMs / 4)));
    this.watchdog.unref();
  }

  #post(message: ToWorker): void {
    if (this.ended) return;
    if (!this.ready) this.queued.push(message);
    else this.worker.postMessage(message);
  }

  /** A player's connection arrived. Replaces any connection they already had. */
  join(player: string, connection: Connection): void {
    const previous = this.connections.get(player);
    this.connections.set(player, connection);
    if (previous && previous !== connection) this.close(previous, CLOSE.replaced, 'connected elsewhere');
    this.#post({ type: 'join', pid: player });
  }

  /** A message from a player, already checked as an envelope. */
  /** The player asks for the match's tick profile, or stops asking. */
  watch(player: string, connection: Connection, on: boolean): void {
    if (this.connections.get(player) !== connection) return;
    this.#post({ type: 'debug', pid: player, on });
  }

  forward(player: string, connection: Connection, type: 'in' | 'do' | 'choose', payload: unknown): void {
    if (this.connections.get(player) !== connection) return;
    this.#post({ type, pid: player, m: payload });
  }

  /** A player's connection closed. */
  drop(player: string, connection: Connection): void {
    if (this.connections.get(player) !== connection) return;
    this.connections.delete(player);
    this.#post({ type: 'drop', pid: player });
  }

  #receive(message: FromWorker): void {
    switch (message.type) {
      case 'ready':
        this.ready = true;
        this.lastBeat = Date.now();
        for (const queued of this.queued.splice(0)) this.worker.postMessage(queued);
        break;
      case 'send': {
        const connection = this.connections.get(message.pid);
        if (connection) this.send(connection, message.message);
        break;
      }
      case 'kick': {
        const connection = this.connections.get(message.pid);
        this.connections.delete(message.pid);
        if (connection) this.close(connection, message.code, message.reason);
        break;
      }
      case 'beat':
        this.lastBeat = Date.now();
        this.stats = { tick: message.tick, entities: message.entities, players: message.players, recording: message.recording };
        break;
      case 'captured':
        this.#capture?.resolve(message.snapshot);
        this.#capture = null;
        break;
      case 'ended':
        this.#finish(message.reason);
        this.worker.terminate();
        break;
    }
  }

  #finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.watchdog);
    for (const connection of this.connections.values()) this.close(connection, CLOSE.ended, reason);
    this.connections.clear();
    this.#capture?.reject(new Error(`m2d-server: the match ended before its capture did (${reason})`));
    this.#capture = null;
    this.reason = reason;
    this.onEnd(this);
  }

  /**
   * Records the match's next ticks with the frame profiler, from empty, and
   * resolves with them as a snapshot: what `profileTrace` exports and
   * `profileReport` reads. The match records nothing before or after. A
   * capture asked for while one runs answers with that one.
   */
  capture({ ticks = MAX_CAPTURE, level = 1 }: CaptureOptions = {}): Promise<ProfileSnapshot> {
    if (!(Number.isInteger(ticks) && ticks >= 1 && ticks <= MAX_CAPTURE)) {
      return Promise.reject(new Error(`m2d-server: ticks must be a whole number from 1 to ${MAX_CAPTURE}`));
    }
    if (level !== 1 && level !== 2) return Promise.reject(new Error('m2d-server: level must be 1 or 2'));
    if (this.ended) return Promise.reject(new Error(`m2d-server: the match has ended (${this.reason})`));
    if (this.#capture) return this.#capture.done;
    let settle!: Omit<Capture, 'done'>;
    const done = new Promise<ProfileSnapshot>((resolve, reject) => { settle = { resolve, reject }; });
    this.#capture = { done, ...settle };
    this.#post({ type: 'capture', ticks, level });
    return done;
  }

  /**
   * Asks the worker to exit between ticks. Terminating a thread that is
   * inside Rapier's WASM, or still loading its modules, can crash the whole
   * process, so `terminate` is only the fallback for a worker that does not
   * answer in time.
   */
  stop(): Promise<void> {
    this.worker.postMessage({ type: 'stop' } satisfies ToWorker);
    this.#finish('server shutting down');
    const fallback = setTimeout(() => this.worker.terminate(), STOP_GRACE_MS);
    return this.exited.finally(() => clearTimeout(fallback));
  }
}
