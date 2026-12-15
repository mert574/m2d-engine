// Cinder Keep's match server, for local play:
//
//   node examples/src/iso/server.ts
//
// then open the keep with `?online=ws://127.0.0.1:8787` in two windows.
//
// This is a development server: it hands a ticket to anyone who asks at
// /dev/ticket. A real deployment gets tickets from its lobby, which signs
// them with the same secret (see `m2d-server/tickets`), and turns
// `devTickets` off. `M2D_SERVER_DEBUG=1` sends the match's ticks to the
// profiler overlay (Shift+F3) of any client that opens it.

import { createServer } from 'm2d-server';

const port = Number(process.env.PORT ?? 8787);
const secret = process.env.TICKET_SECRET ?? 'cinder-keep-development-secret-not-for-production';
const origins = (process.env.ORIGINS ?? 'http://localhost:3000,http://127.0.0.1:3000').split(',');

const server = createServer({
  match: new URL('./keepMatch.ts', import.meta.url),
  secret,
  port,
  host: process.env.HOST ?? '127.0.0.1',
  origins,
  devTickets: true,
  debug: process.env.M2D_SERVER_DEBUG === '1'
});

const bound = await server.start();
console.log(`Cinder Keep match server on ws://127.0.0.1:${bound}/play (origins: ${origins.join(', ')})`);
server.on('matchEnded', ({ id, reason }) => console.log(`match ${id} ended: ${reason}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await server.stop();
    process.exit(0);
  });
}
