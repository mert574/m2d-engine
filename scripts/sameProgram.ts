// Proves a JavaScript to TypeScript conversion changed nothing at runtime
// (knowledge-base/projects/types).
//
//   node scripts/sameProgram.ts examples/src/belt/game.ts ...
//
// Strips the types from each file, parses it and the JavaScript it replaced
// (the same path in HEAD, as `.js` or `.mjs`), and compares the syntax
// trees. Comments, layout, parentheses and the extension of a relative path
// do not count. Every place that differs is printed with both line numbers.
// A field declared without a value (`hp: number;`) is defined as undefined
// after `super()` returns, so it counts unless the class's own constructor
// assigns it; `declare hp: number;` defines nothing.
// Deleted with the ratchet when the conversion is finished.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

type Tree = Record<string, unknown>;
interface Difference { before: number; after: number; what: string }

const root = fileURLToPath(new URL('..', import.meta.url));
const IGNORED = new Set(['start', 'end', 'loc', 'raw']);

const isTree = (value: unknown): value is Tree => typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof RegExp);
const lineOf = (node: Tree): number => (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
const isEmpty = (node: unknown): boolean => isTree(node) && node.type === 'EmptyStatement';

function plain(value: unknown): unknown {
  if (typeof value === 'string') return /^\.{1,2}\//.test(value) ? value.replace(/\.(m?js|m?ts)$/, '') : value;
  return value instanceof RegExp || typeof value === 'bigint' ? String(value) : value;
}

function same(a: unknown, b: unknown): boolean {
  return compare(a, b, { before: 0, after: 0 }).length === 0;
}

function compareLists(a: unknown[], b: unknown[], at: { before: number; after: number }): Difference[] {
  const before = a.filter((node) => !isEmpty(node));
  const after = b.filter((node) => !isEmpty(node));
  if (before.length === after.length) return before.flatMap((node, i) => compare(node, after[i], at));
  let start = 0;
  while (start < before.length && start < after.length && same(before[start], after[start])) start++;
  const [was, is] = [before[start], after[start]];
  return [{
    before: isTree(was) ? lineOf(was) : at.before,
    after: isTree(is) ? lineOf(is) : at.after,
    what: `${before.length} became ${after.length} (statements, members or elements), from here on`
  }];
}

const nameOf = (member: Tree): string => String((member.key as Tree).name ?? (member.key as Tree).value);

function* nodesIn(value: unknown): Generator<Tree> {
  if (Array.isArray(value)) for (const item of value) yield* nodesIn(item);
  if (!isTree(value)) return;
  yield value;
  for (const [key, child] of Object.entries(value)) if (key !== 'loc') yield* nodesIn(child);
}

function assignedByConstructor(members: Tree[]): Set<string> {
  const constructor = members.find((member) => member.kind === 'constructor');
  return new Set([...nodesIn(constructor)]
    .filter((node) => node.type === 'AssignmentExpression' && node.operator === '=')
    .map((node) => node.left as Tree)
    .filter((left) => left.type === 'MemberExpression' && (left.object as Tree).type === 'ThisExpression' && !left.computed)
    .map((left) => String((left.property as Tree).name)));
}

function compareClassBodies(a: Tree, b: Tree): Difference[] {
  const [before, after] = [a.body as Tree[], b.body as Tree[]];
  const had = new Set(before.filter((member) => member.type === 'PropertyDefinition').map(nameOf));
  const isNewField = (member: Tree): boolean => member.type === 'PropertyDefinition' && !member.value && !member.static && !had.has(nameOf(member));
  const assigned = assignedByConstructor(after);
  const wiping = after.filter((member) => isNewField(member) && !assigned.has(nameOf(member)) && (member.key as Tree).type !== 'PrivateIdentifier');
  return [
    ...wiping.map((member) => ({ before: lineOf(a), after: lineOf(member), what: `field '${nameOf(member)}' is defined and the constructor does not assign it: declare it` })),
    ...compareLists(before, after.filter((member) => !isNewField(member)), { before: lineOf(a), after: lineOf(b) })
  ];
}

function compare(a: unknown, b: unknown, at: { before: number; after: number }): Difference[] {
  if (Array.isArray(a) && Array.isArray(b)) return compareLists(a, b, at);
  if (!isTree(a) || !isTree(b)) return plain(a) === plain(b) ? [] : [{ ...at, what: `${String(a)} became ${String(b)}` }];
  const here = a.loc && b.loc ? { before: lineOf(a), after: lineOf(b) } : at;
  if (a.type !== b.type) return [{ ...here, what: `${String(a.type)} became ${String(b.type)}` }];
  if (a.type === 'ClassBody') return compareClassBodies(a, b);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((key) => !IGNORED.has(key)));
  return [...keys].flatMap((key) => compare(a[key], b[key], here));
}

const treeOf = (source: string): unknown => parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true });

function previous(file: string): string {
  const base = relative(root, resolve(file)).replaceAll('\\', '/').replace(/\.m?ts$/, '');
  for (const extension of ['js', 'mjs']) {
    try {
      return execFileSync('git', ['show', `HEAD:${base}.${extension}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
    } catch { /* the other extension */ }
  }
  throw new Error(`${base}: no .js or .mjs in HEAD to compare with`);
}

process.removeAllListeners('warning');
let differing = 0;
for (const file of process.argv.slice(2)) {
  const differences = compare(treeOf(previous(file)), treeOf(stripTypeScriptTypes(readFileSync(file, 'utf8'))), { before: 1, after: 1 });
  if (differences.length) differing++;
  console.log(`${differences.length ? 'DIFFERS' : 'same   '} ${file}`);
  for (const { before, after, what } of differences) console.log(`          line ${before} -> ${after}: ${what}`);
}
process.exitCode = differing ? 1 : 0;
