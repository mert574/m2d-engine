/**
 * Shader source with features cut out, for the switches that price a feature
 * inside a larger shader. A feature's code sits between marker lines:
 *
 * ```glsl
 * //#if vignette
 * color *= vignetteOf(uv);
 * //#else
 * // what runs instead, if anything
 * //#endif
 * ```
 *
 * A name is a switch's name with underscores for spaces (`featureName`).
 * Blocks may nest. The markers are comments, so the source as written is the
 * shader with every feature on; `withoutFeatures(source, [])` only drops the
 * marker lines.
 */
export function withoutFeatures(source: string, off: Iterable<string>): string {
  const cut = new Set(off);
  const kept: string[] = [];
  /** For each open block: whether its current branch is kept. */
  const open: Array<{ name: string; keeping: boolean }> = [];
  const keeping = () => open.every((block) => block.keeping);
  source.split('\n').forEach((line, index) => {
    const marker = /^\s*\/\/#(if|else|endif)\b\s*(\S*)/.exec(line);
    if (!marker) {
      if (keeping()) kept.push(line);
      return;
    }
    const [, directive, name] = marker;
    if (directive === 'if') {
      if (!name) throw new Error(`shader features: //#if without a name on line ${index + 1}`);
      open.push({ name, keeping: !cut.has(name) });
      return;
    }
    const block = open.at(-1);
    if (!block) throw new Error(`shader features: //#${directive} without //#if on line ${index + 1}`);
    if (directive === 'else') block.keeping = cut.has(block.name);
    else open.pop();
  });
  if (open.length) throw new Error(`shader features: //#if ${open.at(-1)!.name} is never closed`);
  return kept.join('\n');
}

/** The features a shader's source marks, in order of first appearance. */
export function shaderFeatures(source: string): string[] {
  return [...new Set([...source.matchAll(/^\s*\/\/#if\s+(\S+)/gm)].map((match) => match[1]!))];
}

/** A cache key for a set of features cut: the same set in any order gives the same key. */
export function featuresKey(off: Iterable<string>): string {
  return [...new Set(off)].sort().join(',');
}

/** The marker name of a switch: `chromatic aberration` is `chromatic_aberration`. */
export function featureName(switchName: string): string {
  return switchName.replaceAll(' ', '_');
}
