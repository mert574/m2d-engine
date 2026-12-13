#!/usr/bin/env node
/**
 * One model compile in a process of its own: `node compileJob.ts '<json>'`.
 *
 * A scan being decimated holds gigabytes and the encoder runs long
 * stretches without yielding; in the host's own process that would stall
 * every request and socket the editor depends on. The result goes to
 * stdout as one JSON line; anything else the stack prints goes to stderr.
 */
import { compileModel } from './compile.ts';
import type { CompileModelOptions, CompileResult } from './compile.ts';

/** The line of JSON a job ends with. */
export type CompileReply = { ok: true; result: CompileResult } | { ok: false; error: string };

const log = console.log;
const answer = (reply: CompileReply): void => log(JSON.stringify(reply));
console.log = (...args: unknown[]) => console.error(...args);
try {
  const result = await compileModel(JSON.parse(process.argv[2]!) as CompileModelOptions);
  answer({ ok: true, result });
} catch (error) {
  answer({ ok: false, error: String((error as Error).message ?? error) });
  process.exitCode = 1;
}
