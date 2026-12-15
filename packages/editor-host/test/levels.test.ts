import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Document, NodeIO, getBounds } from '@gltf-transform/core';
import type { Material, TypedArray } from '@gltf-transform/core';
import { compileModel } from '../src/pipeline/compile.ts';

/** `count` separate triangles standing on z = 0 and reaching `height` up z, as an exporter from a z-up tool leaves them. */
function triangles(doc: Document, count: number, height: number) {
  const positions = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) positions.set([i, 0, 0, i + 1, 0, 0, i + 0.5, 1, height], i * 9);
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const position = doc.createAccessor().setType('VEC3').setArray(positions).setBuffer(buffer);
  return doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', position));
}

/**
 * A pack as Sketchfab exports one: a z-up root at centimetres, two trees
 * side by side, each with two levels and a billboard, and those laid out
 * a few metres apart in turn.
 */
function pack(): Document {
  const doc = new Document();
  doc.createBuffer();
  const root = doc.createNode('Sketchfab_model').setRotation([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]).setScale([0.01, 0.01, 0.01]);
  doc.createScene().addChild(root);
  for (const [name, x] of [['Tree_1', 500], ['Tree_2', -800]] as const) {
    const tree = doc.createNode(name).setTranslation([x, 300, 0]);
    root.addChild(tree);
    tree.addChild(doc.createNode(`${name}_Billboard`).setMesh(triangles(doc, 2, 400)).setTranslation([0, -800, 0]));
    tree.addChild(doc.createNode(`${name}_LOD1`).setMesh(triangles(doc, 20, 400)).setTranslation([0, -400, 0]));
    tree.addChild(doc.createNode(`${name}_LOD0`).setMesh(triangles(doc, 60, 400)));
  }
  return doc;
}

const io = new NodeIO();

describe('a source that brings its own levels', () => {
  it('keeps one model\'s levels in order, billboard last, standing upright on the origin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-levels-'));
    try {
      const source = join(dir, 'pack.gltf');
      await io.write(source, pack());
      const to = join(dir, 'tree.glb');
      const result = await compileModel({ source, to, kind: 'tree', levelsOf: 'Tree_1' });
      expect(result.lods.map((level) => level.triangles)).toEqual([60, 20, 2]);
      const coverages = result.lods.map((level) => level.coverage);
      expect(coverages[0]).toBe(0);
      expect(coverages[1]!).toBeGreaterThan(coverages[2]!);
      const doc = await io.read(to);
      const roots = doc.getRoot().listScenes()[0]!.listChildren();
      expect(roots.map((node) => node.getName())).toEqual(['LOD0', 'LOD1', 'LOD2']);
      // Each four metres tall in y with its foot at the origin, not at the
      // pack's x of 5 m, nor 4 and 8 m back where the pack put the levels after.
      for (const root of roots) {
        const bounds = getBounds(root);
        expect(bounds.max[1] - bounds.min[1]).toBeCloseTo(4, 3);
        expect(bounds.min[1]).toBeCloseTo(0, 3);
        expect(bounds.min[0]).toBeCloseTo(0, 3);
        expect(bounds.min[2]).toBeCloseTo(-0.01, 3);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts further down the chain when level 0 is over the triangle cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-levels-'));
    try {
      const source = join(dir, 'pack.gltf');
      await io.write(source, pack());
      const result = await compileModel({ source, to: join(dir, 'tree.glb'), kind: 'tree', levelsOf: 'Tree_1', maxTriangles: 30 });
      expect(result.lods.map((level) => level.triangles)).toEqual([20, 2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a prop that holds a cut-out', () => {
  /** An indexed n by n grid of quads, 2 m wide, gently curved so it has something to lose. */
  function grid(doc: Document, n: number, material: Material) {
    const positions: number[] = [], indices: number[] = [];
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push(2 * i / n, 2 * j / n, 0.05 * Math.sin(i / n * Math.PI));
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * (n + 1) + i;
        indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
      }
    }
    const buffer = doc.getRoot().listBuffers()[0]!;
    const accessor = (array: TypedArray, type: 'VEC3' | 'SCALAR') => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
    return doc.createPrimitive().setMaterial(material)
      .setAttribute('POSITION', accessor(new Float32Array(positions), 'VEC3'))
      .setIndices(accessor(new Uint32Array(indices), 'SCALAR'));
  }

  it('thins its solid parts with distance, the cut-out kept whole', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm2d-levels-'));
    try {
      const doc = new Document();
      doc.createBuffer();
      // The chain-link fence: dense posts and a wire plane cut out between them.
      const posts = grid(doc, 40, doc.createMaterial('posts'));
      const wire = grid(doc, 1, doc.createMaterial('wire').setAlphaMode('MASK'));
      doc.createScene().addChild(doc.createNode('fence').setMesh(doc.createMesh().addPrimitive(posts).addPrimitive(wire)));
      const source = join(dir, 'fence.gltf');
      await io.write(source, doc);
      const result = await compileModel({ source, to: join(dir, 'fence.glb'), kind: 'prop' });
      expect(result.lods.length).toBeGreaterThan(1);
      expect(result.lods.at(-1)!.triangles).toBeLessThan(result.lods[0]!.triangles / 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
