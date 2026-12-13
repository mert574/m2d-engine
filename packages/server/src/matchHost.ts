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
  onEnd(host: MatchHost): void;
  /** Deliver a message on a connection. */
  send(connection: Connection, message: ServerMessage): void;
  close(connection: Connection, code: number, reason: string): void;
}

/** What a match last reported of itself. */
export interface MatchStats { tick: number; entities: number; players: number }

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

  constructor(id: string, { module, memoryMb, watchdogMs, onEnd, send, close }: MatchHostOptions) {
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
    this.stats = { tick: 0, entities: 0, players: 0 };

    this.worker = new Worker(WORKER, {
      workerData: { module: String(module), matchId: id } satisfies MatchWorkerData,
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
        this.stats = { tick: message.tick, entities: message.entities, players: message.players };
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
    this.reason = reason;
    this.onEnd(this);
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
