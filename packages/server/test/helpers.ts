import WebSocket from 'ws';
import { initPhysics } from 'm2d-engine/physics';
import { M2D } from 'm2d-engine';
import { NetClient } from 'm2d-engine/net';
import { createServer, issueTicket } from '../src/index.ts';
import type { ServerMessage } from 'm2d-engine/net';
import type { ServerOptions } from '../src/index.ts';
import { INPUT, GAME_OPTIONS, registerArena } from './fixtures/arenaGame.ts';

export const SECRET = 's'.repeat(40);

/** A running test server, and the tickets it takes. */
export type TestServer = Awaited<ReturnType<typeof startServer>>;

/** Who a client plays as: the match, the keys it holds each tick, its choices. */
export interface JoinOptions { match?: string; held?: () => string[]; choices?: Record<string, string> }

/** What a raw socket says as it connects. */
export interface RawSocketOptions { ticket?: string; origin?: string; query?: string; deflate?: boolean }

/** A server on a free port, with one of the fixture match modules. */
export async function startServer(fixture = 'arenaMatch', options: Partial<ServerOptions> = {}) {
  const server = createServer({ match: new URL(`./fixtures/${fixture}.ts`, import.meta.url), secret: SECRET, host: '127.0.0.1', ...options });
  const port = await server.start();
  const url = `ws://127.0.0.1:${port}/play`;
  return {
    server, port, url,
    ticket: (player: string, match = 'm1') => issueTicket(SECRET, { player, match }),
    stop: () => server.stop()
  };
}

/** A client game connected as `player`, ticking in real time. */
export async function joinAs(env: TestServer, player: string, { match = 'm1', held = () => [], choices = {} }: JoinOptions = {}) {
  await initPhysics();
  const game = new M2D(null, { headless: true, ...GAME_OPTIONS });
  for (const [name, value] of Object.entries(choices)) game.choices.set(name, value);
  // The join banner would be one block per test in the suite's output.
  game.netLogLevel = 0;
  registerArena(game);
  game.input.setSnapshotSource(() => ({ down: held() }));
  const net = await NetClient.connect(game, { url: env.url, ticket: env.ticket(player, match), schema: INPUT });
  const timer = setInterval(() => game.step(1), 1000 / 60);
  const closed = new Promise<{ code: number; reason: string }>((resolve) => net.on('close', resolve));
  let left = false;
  return {
    game, net, closed,
    leave() {
      if (left) return;
      left = true;
      clearInterval(timer);
      net.close();
      game.destroy();
    },
    stopTicking() { clearInterval(timer); }
  };
}

/** A raw socket, for saying things a well-behaved client never would. */
export function rawSocket(url: string, { ticket, origin, query = '', deflate = false }: RawSocketOptions = {}) {
  const target = ticket === undefined ? `${url}${query}` : `${url}?ticket=${encodeURIComponent(ticket)}${query}`;
  const ws = new WebSocket(target, { origin, perMessageDeflate: deflate });
  const messages: ServerMessage[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const opened = new Promise<WebSocket>((resolve, reject) => {
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
    ws.on('error', (error) => reject(error));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  return { ws, messages, opened, closed };
}

/** Poll until `check` returns something truthy. */
export async function until<T>(check: () => T | Promise<T>, { timeout = 5000, every = 20 } = {}): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}
