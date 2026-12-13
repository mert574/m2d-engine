import type { ClientSocket } from '../../src/net/client.ts';

/** A message a client sent, as the server would parse it. */
export interface SentMessage { t: string; [field: string]: unknown }

/** The client's end of `fakeSocket`, and the server's side of it. */
export interface FakeSocket extends ClientSocket {
  readyState: number;
  outbox: SentMessage[];
  deliver(message: object): void;
}

/**
 * A socket pair for driving `NetClient` without a server process: what the
 * client sends lands in `outbox`; `deliver` plays a server message back.
 */
export function fakeSocket(): FakeSocket {
  return {
    readyState: 1,
    outbox: [],
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) { this.outbox.push(JSON.parse(data)); },
    close(code = 1005, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); },
    deliver(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  };
}
