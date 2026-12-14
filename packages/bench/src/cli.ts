#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildExamples } from './build.ts';
import { describeResult } from './results.ts';
import type { BenchResult } from './results.ts';
import { runBench } from './run.ts';
import type { Subject } from './run.ts';
import { SCENES } from './scenes.ts';

const USAGE = `npm run bench -- [scene ...] [options]

Scenes: ${Object.keys(SCENES).join(', ')}. All of them by default.

  --repeats <n>    visits to each scene (5)
  --frames <n>     frames measured in each visit, twice: recorder off, then on (60)
  --out <file>     where the result goes (.bench/results/<commit>-<time>.json)
  --software       measure a GPU that draws on the CPU
  --delay <ms>     make every frame longer, to check that the benchmark notices`;

const repo = resolve(import.meta.dirname, '../../..');
const work = join(repo, '.bench');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repeats: { type: 'string', default: '5' },
    frames: { type: 'string', default: '60' },
    out: { type: 'string' },
    software: { type: 'boolean', default: false },
    delay: { type: 'string', default: '0' },
    help: { type: 'boolean', default: false }
  }
});

const say = (text: string) => { process.stdout.write(`${text}\n`); };

function atLeast(least: number, option: 'repeats' | 'frames' | 'delay'): number {
  const value = Number(values[option]);
  if (!(value >= least)) throw new Error(`--${option} must be a number of at least ${least}, got "${values[option]}"`);
  return value;
}

/** The commit of the folder's files, with `+` when some are changed. */
function commitOf(folder: string): string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim();
  return git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain', '--untracked-files=no') ? '+' : '');
}

async function build(checkout: string, commit: string, scenes: readonly string[]): Promise<Subject> {
  say(`Building ${commit}`);
  const out = join(work, 'builds', commit);
  await buildExamples(checkout, [...new Set(scenes.map((scene) => SCENES[scene]!.example))], out);
  return { commit, roots: [out, join(checkout, 'examples/src')] };
}

async function save(result: BenchResult, file = join(work, 'results', `${result.commit}-${result.date.replace(/[:.]/g, '-')}.json`)): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
  say(`Saved ${relative(process.cwd(), file)}`);
}

async function main(): Promise<void> {
  if (values.help) {
    say(USAGE);
    return;
  }
  const scenes = positionals.length ? positionals : Object.keys(SCENES);
  const unknown = scenes.filter((scene) => !SCENES[scene]);
  if (unknown.length) throw new Error(`no scene called ${unknown.join(', ')}.\n\n${USAGE}`);
  const options = {
    scenes, repeats: atLeast(1, 'repeats'), frames: atLeast(1, 'frames'), delayMs: atLeast(0, 'delay'), allowSoftware: values.software, log: say
  };
  const [result] = await runBench([await build(repo, commitOf(repo), scenes)], options);
  say(`\n${describeResult(result!)}\n`);
  await save(result!, values.out && resolve(values.out));
}

// An exit closes the browser; dying of a signal would leave it running.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

await main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
