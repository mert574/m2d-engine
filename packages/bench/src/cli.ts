#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildExamples } from './build.ts';
import { checkOut, copyBuiltAssets } from './checkout.ts';
import { describeDifferences } from './compare.ts';
import { describeCosts, describeResult } from './results.ts';
import type { BenchResult, CostResult } from './results.ts';
import { runBench, runCosts } from './run.ts';
import type { Subject, View } from './run.ts';
import { SCENES } from './scenes.ts';

const USAGE = `npm run bench -- [scene ...] [options]
npm run bench -- [scene ...] --compare <commit> [--to <commit>]
npm run bench -- --diff <before.json> <after.json>

Scenes: ${Object.keys(SCENES).join(', ')}. All of them by default.

  --compare <c>    measure this commit and the working folder in turn, and compare them
  --to <c>         compare with this commit instead of the working folder
  --copy-assets    copy the built models and sprites into the commits' checkouts
  --diff           compare two results that are already saved
  --costs [rounds] what each rendering feature costs each scene, switching it off and on (4 rounds)
  --repeats <n>    visits to each scene (5)
  --frames <n>     frames measured in each visit, twice: recorder off, then on (60)
  --view <w>x<h>@<scale>  the page's size and device pixel ratio (1280x720@1)
  --out <file>     where the result goes (.bench/results/<time>-<commit>.json)
  --software       measure a GPU that draws on the CPU
  --delay <ms>     make every frame longer, to check that the benchmark notices`;

const repo = resolve(import.meta.dirname, '../../..');
const work = join(repo, '.bench');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repeats: { type: 'string', default: '5' },
    frames: { type: 'string', default: '60' },
    view: { type: 'string', default: '1280x720@1' },
    out: { type: 'string' },
    software: { type: 'boolean', default: false },
    delay: { type: 'string', default: '0' },
    compare: { type: 'string' },
    to: { type: 'string' },
    'copy-assets': { type: 'boolean', default: false },
    diff: { type: 'boolean', default: false },
    costs: { type: 'boolean', default: false },
    rounds: { type: 'string', default: '4' },
    help: { type: 'boolean', default: false }
  }
});

const say = (text: string) => { process.stdout.write(`${text}\n`); };

function atLeast(least: number, option: 'repeats' | 'frames' | 'delay' | 'rounds'): number {
  const value = Number(values[option]);
  if (!(value >= least)) throw new Error(`--${option} must be a number of at least ${least}, got "${values[option]}"`);
  return value;
}

function viewOf(text: string): View {
  const [, width, height, scale] = /^(\d+)x(\d+)(?:@([\d.]+))?$/.exec(text) ?? [];
  if (!width || !height) throw new Error(`--view must look like 1512x850@2, got "${text}"`);
  return { width: Number(width), height: Number(height), scale: Number(scale ?? 1) };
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

async function buildCommit(revision: string, scenes: readonly string[]): Promise<Subject> {
  say(`Checking out ${revision}`);
  const { folder, commit } = await checkOut(repo, revision, join(work, 'checkouts'));
  if (values['copy-assets']) say(`Copied ${await copyBuiltAssets(repo, folder)} built files`);
  return build(folder, commit, scenes);
}

async function subjectsFor(scenes: readonly string[]): Promise<Subject[]> {
  if (values.compare === undefined) {
    if (values.to !== undefined) throw new Error('--to needs --compare: the commit to start from');
    return [await build(repo, commitOf(repo), scenes)];
  }
  const before = await buildCommit(values.compare, scenes);
  return [before, values.to === undefined ? await build(repo, commitOf(repo), scenes) : await buildCommit(values.to, scenes)];
}

async function diffSaved(): Promise<void> {
  if (positionals.length !== 2) throw new Error('--diff takes two result files');
  const [before, after] = await Promise.all(positionals.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as BenchResult));
  say(describeDifferences(before!, after!));
}

async function save(result: BenchResult | CostResult, file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
  say(`Saved ${relative(process.cwd(), file)}`);
}

const resultFile = ({ date, commit }: BenchResult, side = '') => join(work, 'results', `${date.replace(/[:.]/g, '-')}-${side}${commit}.json`);

async function main(): Promise<void> {
  if (values.help) {
    say(USAGE);
    return;
  }
  if (values.diff) return diffSaved();
  const scenes = positionals.length ? positionals : Object.keys(SCENES);
  const unknown = scenes.filter((scene) => !SCENES[scene]);
  if (unknown.length) throw new Error(`no scene called ${unknown.join(', ')}.\n\n${USAGE}`);
  const options = {
    scenes, repeats: atLeast(1, 'repeats'), frames: atLeast(1, 'frames'), delayMs: atLeast(0, 'delay'), view: viewOf(values.view), allowSoftware: values.software, log: say
  };
  if (values.out && values.compare !== undefined) throw new Error('--out names one file, and a comparison makes two');
  if (values.costs) {
    if (values.compare !== undefined) throw new Error('--costs measures the working folder; it takes no --compare');
    const result = await runCosts(await build(repo, commitOf(repo), scenes), { ...options, rounds: atLeast(3, 'rounds') });
    say(`\n${describeCosts(result)}\n`);
    return save(result, values.out === undefined ? join(work, 'results', `${result.date.replace(/[:.]/g, '-')}-costs-${result.commit}.json`) : resolve(values.out));
  }
  const [first, second] = await runBench(await subjectsFor(scenes), options);
  say(`\n${second ? describeDifferences(first!, second) : describeResult(first!)}\n`);
  if (!second) return save(first!, values.out === undefined ? resultFile(first!) : resolve(values.out));
  await save(first!, resultFile(first!, 'before-'));
  await save(second, resultFile(second, 'after-'));
}

// An exit closes the browser; dying of a signal would leave it running.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

await main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
