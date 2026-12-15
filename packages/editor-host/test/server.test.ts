import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { settle } from '../src/playtest.ts';
import type { RunReport } from '../src/server.ts';
import { structure, type Rest } from 'm2d-editor-core';
import { Companion, Project, renderCredits } from '../src/index.ts';
import { createProject } from '../src/templates.ts';

/**
 * The companion and its MCP server, driven by a real client over a real
 * transport — the proof that an agent can reach a project without a
 * browser, which is the milestone this package exists for.
 */

let root: string;
let companion: Companion;
let client: Client;

const level = (fields: Record<string, unknown> = {}) => JSON.stringify({
  version: 7, type: 'level', name: 'room',
  world: { gravity: { x: 0, y: 1000 } },
  prefabs: { wall: { actor: 'Block', physics: { bodyType: 'static' } } },
  layers: [{ name: 'main', objects: [{ id: 'floor', prefab: 'wall', x: 0, y: 0 }] }],
  ...fields
}, null, 2);

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'm2d-editor-host-'));
  await mkdir(join(root, 'scenes'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'junk'), { recursive: true });
  await writeFile(join(root, 'scenes', 'room.json'), level());
  await writeFile(join(root, 'scenes', 'menu.json'), JSON.stringify({
    version: 7, type: 'ui', name: 'menu',
    elements: [{ type: 'rect', id: 'background', fill: true, color: '#111' }]
  }, null, 2));
  await writeFile(join(root, 'scenes', 'lot.json'), level({ name: 'lot', generator: 'scripts/buildLot.mjs' }));
  await writeFile(join(root, 'scenes', 'broken.json'), level({ layers: [{ name: 'main', objects: [{ prefab: 'wall', x: 0, y: 0 }] }] }));
  // Not scenes: a manifest, a config, and something under node_modules.
  await writeFile(join(root, 'assets.json'), JSON.stringify({ version: 1, assets: {} }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
  await writeFile(join(root, 'node_modules', 'junk', 'scene.json'), level({ name: 'decoy' }));

  companion = new Companion({ root });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0' });
  await Promise.all([companion.mcp.connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client?.close();
  await companion?.close();
  await rm(root, { recursive: true, force: true });
});

/** The text of a tool result, which is how these tools answer. */
const textOf = (result: unknown) =>
  (((result as { content?: unknown }).content as Array<{ type: string; text?: string }> | undefined) ?? [])
    .filter((part) => part.type === 'text').map((part) => part.text).join('\n');

describe('the MCP server', () => {
  it('advertises its tools to a client', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'audit_project', 'bake_navmesh', 'build_project', 'create_scene', 'delete_scene', 'edit_look', 'edit_project', 'edit_scene', 'find_uses', 'import_asset', 'inspect_node', 'list_assets',
      'list_components', 'list_scenes', 'look_at', 'outline_scene', 'profile_scene', 'read_project', 'read_scene', 'redo', 'rename_entry', 'rename_scene', 'run_scene', 'save_scene',
      'screenshot_scene', 'search_library', 'settle_scene', 'undo', 'validate_scene'
    ]);
    // Every tool says what it is for: the description is the agent's
    // only documentation.
    for (const tool of tools) expect(tool.description?.length ?? 0).toBeGreaterThan(40);
  });

  it('list_components names each entry\'s origin from the game\'s registries', async () => {
    const { createServer } = await import('../src/server.ts');
    const { Entity, M2D } = await import('m2d-engine');
    const { initPhysics } = await import('m2d-engine/physics');
    await initPhysics();
    const game = new M2D(null, { headless: true });
    class Block extends Entity { static override description = 'A wall of the room'; }
    const { actors, prefabTemplates } = game;
    actors.set('Block', Block);
    actors.set('Shared', Block, 'kit');
    class Mist extends Entity { static override description = 'Drawn by the 3D renderer'; static override dimensions = 3 as const; static override tool = { color: '#38bdf8', label: 'mist' }; }
    actors.set('Mist', Mist, 'kit');
    // The shape a kit registers (m2d-kit/actors); inlined so the host's
    // tests do not compile the kit. The kit's own fragments are played in
    // examples/test/kitCast.test.ts.
    prefabTemplates.set('mob', { description: 'A walking enemy', dimensions: 2, prefab: {
      actor: 'Block', physics: { bodyType: 'dynamic', lockRotation: true },
      constraints: { health: { type: 'Health', params: { maxHealth: 60, whenDead: 'remove' } } }
    } }, 'kit');
    const mcp = createServer(companion.session, { game: async () => game });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const origins = new Client({ name: 'origins', version: '0' });
    await Promise.all([mcp.connect(serverSide), origins.connect(clientSide)]);
    try {
      const listed = JSON.parse(textOf(await origins.callTool({ name: 'list_components', arguments: {} })));
      const of = (name: string) => listed.actors.find((actor: { name: string }) => actor.name === name);
      expect(of('Block').origin).toBe('game');
      expect(of('Shared').origin).toBe('kit');
      expect(of('Prop').origin).toBe('engine');
      // An actor for one dimension says so, and a level of the other is refused naming it.
      expect(of('Mist').dimensions).toBe(3);
      expect(of('Mist').tool).toEqual({ color: '#38bdf8', label: 'mist' });
      expect(of('SpawnPoint').tool).toMatchObject({ label: 'spawn' });
      expect(of('Block').dimensions).toBeUndefined();
      await origins.callTool({ name: 'edit_scene', arguments: { path: 'scenes/room.json', label: 'Mist', ops: [
        { op: 'set', path: ['prefabs', 'mist'], value: { actor: 'Mist' } }
      ] } });
      expect(textOf(await origins.callTool({ name: 'validate_scene', arguments: { path: 'scenes/room.json' } }))).toMatch(/prefabs\.mist\.actor.*Mist is for a 3D level, and this level is 2D/);
      await origins.callTool({ name: 'undo', arguments: { path: 'scenes/room.json' } });
      expect(listed.constraints.find((c: { name: string }) => c.name === 'Health').origin).toBe('engine');

      // A prefab template is offered whole, and an agent's generic edit
      // copies it into the scene; the scene then validates with it in.
      const mob = listed.prefabs.find((p: { name: string }) => p.name === 'mob');
      expect(mob.origin).toBe('kit');
      expect(mob.prefab.actor).toBe('Block');
      await origins.callTool({ name: 'edit_scene', arguments: { path: 'scenes/room.json', label: 'Insert prefab mob', ops: [
        { op: 'set', path: ['prefabs', 'mob'], value: mob.prefab }
      ] } });
      const report = textOf(await origins.callTool({ name: 'validate_scene', arguments: { path: 'scenes/room.json' } }));
      expect(report).not.toMatch(/prefabs\.mob/);
      await origins.callTool({ name: 'undo', arguments: { path: 'scenes/room.json' } });
    } finally {
      await origins.close();
    }
  });

  it('lists the project\'s scenes and nothing else', async () => {
    const scenes = JSON.parse(textOf(await client.callTool({ name: 'list_scenes', arguments: {} })));
    expect(scenes.map((s: { path: string }) => s.path))
      .toEqual(['scenes/broken.json', 'scenes/lot.json', 'scenes/menu.json', 'scenes/room.json']);
    // The manifest, the package.json and node_modules are not scenes.
    expect(JSON.stringify(scenes)).not.toMatch(/assets\.json|package\.json|decoy/);
    expect(scenes.find((s: { name: string }) => s.name === 'menu').type).toBe('ui');
    expect(scenes.find((s: { name: string }) => s.name === 'lot').generator).toBe('scripts/buildLot.mjs');
  });

  it('reads a scene as canonical text', async () => {
    const text = textOf(await client.callTool({ name: 'read_scene', arguments: { path: 'scenes/room.json' } }));
    expect(JSON.parse(text).name).toBe('room');
    expect(text).toContain('"version": 7');
  });

  it('validates, and reports a problem with its field path', async () => {
    const good = await client.callTool({ name: 'validate_scene', arguments: { path: 'scenes/room.json' } });
    expect(textOf(good)).toBe('valid');
    expect(good.isError).toBeFalsy();

    const bad = await client.callTool({ name: 'validate_scene', arguments: { path: 'scenes/broken.json' } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/layers\[0\]\.objects\[0\]\.id: missing or non-string id/);
  });

  it('refuses a path outside the project', async () => {
    const result = await client.callTool({ name: 'read_scene', arguments: { path: '../../etc/passwd' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/outside the project/);
  });
});

describe('search and audit', () => {
  it('finds uses across scenes and flags the missing and the unused', async () => {
    await writeFile(join(root, 'orphan.png'), Buffer.from([137, 80, 78, 71]));
    await writeFile(join(root, 'scenes', 'woods.json'), level({
      name: 'woods',
      assets: { spritesheets: { bark: { url: 'art/bark.png', frameWidth: 8, frameHeight: 8 } } },
      prefabs: { tree: { actor: 'Block', spritesheet: 'bark', physics: { bodyType: 'static' } }, stump: { actor: 'Block', physics: { bodyType: 'static' } } },
      layers: [{ name: 'main', objects: [{ id: 'tree-1', prefab: 'tree', x: 0, y: 0 }], scenes: [{ id: 'room-1', scene: 'room', x: 0, y: 0 }] }]
    }));
    try {
      const uses = JSON.parse(textOf(await client.callTool({ name: 'find_uses', arguments: { scope: 'scene', name: 'room' } })));
      expect(uses).toEqual({ scenes: [{ scene: 'scenes/woods.json', at: ['layers[0].scenes[0].scene'] }], count: 1 });
      const sheet = JSON.parse(textOf(await client.callTool({ name: 'find_uses', arguments: { scope: 'spritesheet', name: 'bark' } })));
      expect(sheet.count).toBe(1);

      const audit = JSON.parse(textOf(await client.callTool({ name: 'audit_project', arguments: {} })));
      expect(audit.missingFiles).toEqual([{ scene: 'scenes/woods.json', url: 'art/bark.png', at: 'assets.spritesheets.bark.url' }]);
      expect(audit.unusedFiles).toEqual(['orphan.png']);
      expect(audit.unusedPrefabs).toContainEqual({ scene: 'scenes/woods.json', prefab: 'stump' });
      expect(audit.sceneUses).toEqual([{ scene: 'scenes/woods.json', to: 'room', count: 1 }]);
    } finally {
      await rm(join(root, 'orphan.png'));
      await rm(join(root, 'scenes', 'woods.json'));
      companion.session.forget('scenes/woods.json');
    }
  });
});

describe('the project declaration', () => {
  it('reads m2d.project.json: one game, with defaults for what it omits', async () => {
    await writeFile(join(root, 'm2d.project.json'), JSON.stringify({ name: 'Rooms', definition: 'src/game.js' }));
    const project = new Project(root);
    expect(await project.declared()).toBe(true);
    expect(await project.config()).toEqual({
      name: 'Rooms', definition: 'src/game.js', hooks: null, scenes: 'scenes', basePath: '.',
      initialScene: null, display: {}, actions: {}, choices: {}, layers: [], navAreas: {}, navAgents: {}
    });
    await rm(join(root, 'm2d.project.json'));
  });

  it('is read and edited over MCP, canonically, and an invalid edit is refused whole', async () => {
    await writeFile(join(root, 'm2d.project.json'), JSON.stringify({ name: 'Rooms', definition: 'src/game.js' }));
    try {
      const read = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
      expect(read.file).toEqual({ name: 'Rooms', definition: 'src/game.js' });
      expect(read.problems).toEqual([]);
      expect(read.fields.map((field: { key: string }) => field.key)).toEqual(expect.arrayContaining(['initialScene', 'display', 'input']));

      const edited = await client.callTool({ name: 'edit_project', arguments: { ops: [
        { op: 'set', path: ['initialScene'], value: 'menu' },
        { op: 'set', path: ['input'], value: { actions: { menu: ['Escape'] } } }
      ] } });
      expect(edited.isError).toBeFalsy();
      const onDisk = await readFile(join(root, 'm2d.project.json'), 'utf8');
      expect(JSON.parse(onDisk)).toEqual({ name: 'Rooms', definition: 'src/game.js', initialScene: 'menu', input: { actions: { menu: ['Escape'] } } });
      expect((await new Project(root).config()).actions).toEqual({ menu: ['Escape'] });

      const refused = await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['display'], value: { aspectMode: 'stretch' } }] } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/display.aspectMode/);
      expect(await readFile(join(root, 'm2d.project.json'), 'utf8')).toBe(onDisk);

      // The choices a scene's `set` may name, which the host builds its game with.
      await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['choices'], value: { car: { values: ['tourer', 'sprint'], initial: 'tourer' } } }] } });
      expect((await new Project(root).config()).choices).toEqual({ car: { values: ['tourer', 'sprint'], initial: 'tourer' } });

      // The collision layers a prefab's physics names, which the host's validator and the editor's games are built with.
      await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['layers'], value: ['ship', 'rock'] }] } });
      expect((await new Project(root).config()).layers).toEqual(['ship', 'rock']);
    } finally {
      await rm(join(root, 'm2d.project.json'));
    }
  });

  it('sets the quality levels over MCP, and refuses a default that names no level', async () => {
    await writeFile(join(root, 'm2d.project.json'), JSON.stringify({ name: 'Rooms' }));
    try {
      const read = JSON.parse(textOf(await client.callTool({ name: 'read_project', arguments: {} })));
      expect(read.fields.map((field: { key: string }) => field.key)).toContain('quality');
      const quality = { textures: { levels: { '2k': 2048, '0.5k': 512 }, default: '0.5k' } };
      const set = await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['quality'], value: quality }] } });
      expect(set.isError).toBeFalsy();
      const onDisk = await readFile(join(root, 'm2d.project.json'), 'utf8');
      expect(JSON.parse(onDisk).quality).toEqual(quality);

      const refused = await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['quality', 'textures', 'default'], value: '4k' }] } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/quality\.textures\.default.*names no level/);
      expect(await readFile(join(root, 'm2d.project.json'), 'utf8')).toBe(onDisk);
    } finally {
      await rm(join(root, 'm2d.project.json'));
    }
  });

  it('refuses to edit a project file that does not parse, leaving it as it is', async () => {
    await writeFile(join(root, 'm2d.project.json'), '{ "name": "Rooms", }');
    try {
      const refused = await client.callTool({ name: 'edit_project', arguments: { ops: [{ op: 'set', path: ['name'], value: 'Other' }] } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/does not parse/);
      expect(await readFile(join(root, 'm2d.project.json'), 'utf8')).toBe('{ "name": "Rooms", }');
    } finally {
      await rm(join(root, 'm2d.project.json'));
    }
  });

  it('falls back to the folder name and no code when there is no declaration', async () => {
    const project = new Project(root);
    expect(await project.declared()).toBe(false);
    const config = await project.config();
    expect(config.definition).toBeNull();
    expect(config.name).toContain('m2d-editor-host-');
  });
});

describe('agents edit through the session', () => {
  it('edits, undoes, redoes and saves, in one history the editor shares', async () => {
    const heard: string[] = [];
    const off = companion.session.onChange((event) => heard.push(`${event.kind}:${event.revision}`));
    const path = 'scenes/menu.json';
    const ops = [{ op: 'set', path: ['elements', 0, 'color'], value: '#224466' }];

    const edited = await client.callTool({ name: 'edit_scene', arguments: { path, label: 'Recolour', ops } });
    expect(edited.isError).toBeFalsy();
    expect(JSON.parse(textOf(edited))).toMatchObject({ revision: 1, dirty: true, undo: 'Recolour (agent)' });
    expect(textOf(await client.callTool({ name: 'read_scene', arguments: { path } }))).toContain('#224466');
    // Not on disk until saved.
    expect(await readFile(join(root, path), 'utf8')).not.toContain('#224466');

    await client.callTool({ name: 'undo', arguments: { path } });
    expect(textOf(await client.callTool({ name: 'read_scene', arguments: { path } }))).toContain('#111');
    await client.callTool({ name: 'redo', arguments: { path } });
    await client.callTool({ name: 'save_scene', arguments: { path } });
    expect(await readFile(join(root, path), 'utf8')).toContain('#224466');
    expect(heard).toEqual(['edit:1', 'undo:2', 'redo:3', 'saved:3']);

    // The save comes back from the watcher as an echo, and changes nothing.
    expect(await companion.session.fileChanged(path)).toBeNull();
    off();
  });

  it('creates, renames and deletes scene files', async () => {
    const made = JSON.parse(textOf(await client.callTool({ name: 'create_scene', arguments: { name: 'Cellar Two', type: 'level', dimensions: 3 } })));
    expect(made.path).toBe('scenes/Cellar-Two.json');
    const written = JSON.parse(await readFile(join(root, made.path), 'utf8'));
    expect(written).toMatchObject({ type: 'level', name: 'Cellar Two', world: { dimensions: 3 } });
    // Listed, and refused a second time.
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_scenes', arguments: {} }))) as Array<{ path: string }>;
    expect(listed.map((scene) => scene.path)).toContain(made.path);
    expect((await client.callTool({ name: 'create_scene', arguments: { name: 'Cellar Two' } })).isError).toBe(true);

    const copy = JSON.parse(textOf(await client.callTool({ name: 'create_scene', arguments: { name: 'room-copy', copyOf: 'scenes/room.json' } })));
    expect(JSON.parse(await readFile(join(root, copy.path), 'utf8'))).toMatchObject({ name: 'room-copy', prefabs: { wall: expect.anything() } });

    const moved = JSON.parse(textOf(await client.callTool({ name: 'rename_scene', arguments: { path: copy.path, name: 'room-two' } })));
    expect(moved.path).toBe('scenes/room-two.json');
    expect(await readFile(join(root, copy.path), 'utf8').catch(() => 'gone')).toBe('gone');

    // Dirty documents do not move.
    await client.callTool({ name: 'edit_scene', arguments: { path: moved.path, label: 'Tweak', ops: [{ op: 'set', path: ['title'], value: 'x' }] } });
    expect((await client.callTool({ name: 'rename_scene', arguments: { path: moved.path, name: 'nope' } })).isError).toBe(true);

    for (const path of [made.path, moved.path]) {
      expect((await client.callTool({ name: 'delete_scene', arguments: { path } })).isError).toBeFalsy();
    }
    expect((await client.callTool({ name: 'delete_scene', arguments: { path: made.path } })).isError).toBe(true);
    // A name is a file stem, never a path: it cannot leave the scenes folder.
    const tamed = JSON.parse(textOf(await client.callTool({ name: 'create_scene', arguments: { name: '../escape' } })));
    expect(tamed.path).toBe('scenes/escape.json');
    await client.callTool({ name: 'delete_scene', arguments: { path: tamed.path } });
  });

  it('builds a path and renames it with its followers, in steps an agent can take', async () => {
    const path = 'scenes/room.json';
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { path, ...args } });
    await call('edit_scene', { label: 'Add a route', ops: [
      { op: 'set', path: ['paths'], value: { beat: { points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] } } },
      { op: 'set', path: ['layers', 0, 'objects', 0, 'constraints'], value: { patrol: { type: 'PathFollow', params: { path: 'beat' } } } }
    ] });
    await call('edit_scene', { label: 'Bend it', ops: [{ op: 'insert', path: ['paths', 'beat', 'points'], index: 1, value: { x: 50, y: 40 } }] });
    expect(textOf(await call('outline_scene', {}))).toContain('beat');

    const renamed = await call('rename_entry', { kind: 'paths', from: 'beat', to: 'round' });
    expect(JSON.parse(textOf(renamed))).toMatchObject({ undo: 'Rename beat to round (agent)' });
    const doc = JSON.parse(textOf(await call('read_scene', {}))) as { paths: Record<string, { points: unknown[] }>; layers: Array<{ objects: Array<{ constraints: { patrol: { params: { path: string } } } }> }> };
    expect(Object.keys(doc.paths)).toEqual(['round']);
    expect(doc.paths.round!.points).toHaveLength(3);
    expect(doc.layers[0]!.objects[0]!.constraints.patrol.params.path).toBe('round');
    expect((await call('rename_entry', { kind: 'paths', from: 'nope', to: 'x' })).isError).toBe(true);

    for (let i = 0; i < 3; i++) await call('undo', {});
    expect(companion.session.isDirty(path)).toBe(false);
  });

  it('works a lighting cycle through the Look tab\'s actions', async () => {
    const path = 'scenes/room.json';
    const before = (await companion.session.snapshot(path)).state.undo;
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { path, ...args } });
    await call('edit_scene', { label: 'Light', ops: [{ op: 'set', path: ['world', 'lighting'], value: { ambient: '#ffffff' } }] });
    await call('edit_look', { action: 'startCycle' });
    await call('edit_scene', { label: 'Night', ops: [{ op: 'set', path: ['world', 'cycle', 'states', 1, 'lighting', 'ambient'], value: '#000000' }] });

    const halfway = JSON.parse(textOf(await call('look_at', { phase: 0.5 })));
    expect(halfway).toMatchObject({ phase: 0.5, states: ['day', 'night'], lighting: { ambient: 'rgb(128, 128, 128)' } });
    expect(halfway.strip).toHaveLength(9);

    await call('edit_look', { action: 'addState', phase: 0.5, name: 'dusk' });
    expect(JSON.parse(textOf(await call('look_at', {}))).states).toEqual(['day', 'dusk', 'night']);
    await call('edit_scene', { label: 'Start at night', ops: [{ op: 'set', path: ['world', 'cycle', 'phase'], value: 2 }] });
    await call('edit_look', { action: 'removeState', index: 0 });
    const after = JSON.parse(textOf(await call('look_at', {})));
    expect(after).toMatchObject({ phase: 1, states: ['dusk', 'night'] });
    expect((await call('edit_look', { action: 'removeState', index: 0 })).isError).toBe(true);
    expect(textOf(await call('edit_look', { action: 'addState' }))).toMatch(/addState needs a phase/);

    for (let i = 0; i < 6; i++) await call('undo', {});
    expect((await companion.session.snapshot(path)).state.undo).toBe(before);
  });

  it('refuses a malformed edit whole, saying where', async () => {
    const result = await client.callTool({
      name: 'edit_scene',
      arguments: { path: 'scenes/room.json', label: 'Bad', ops: [
        { op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: 5 },
        { op: 'set', path: ['layers', 9, 'objects', 0, 'x'], value: 5 }
      ] }
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/layers\[9\]/);
    expect((await companion.session.document('scenes/room.json')).dirty).toBe(false);
  });

  it('refuses edits to a generated scene, except the one that detaches it', async () => {
    const path = 'scenes/lot.json';
    const refused = await client.callTool({ name: 'edit_scene', arguments: {
      path, label: 'Move', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: 9 }]
    } });
    expect(textOf(refused)).toMatch(/generated by scripts\/buildLot\.mjs/);
    const detached = await client.callTool({ name: 'edit_scene', arguments: {
      path, label: 'Detach', ops: [{ op: 'set', path: ['generator'] }]
    } });
    expect(detached.isError).toBeFalsy();
    expect((await companion.session.document(path)).generator).toBeNull();
    await client.callTool({ name: 'undo', arguments: { path } });
  });

  it('outlines and inspects with the paths edits address', async () => {
    const outline = JSON.parse(textOf(await client.callTool({ name: 'outline_scene', arguments: { path: 'scenes/room.json' } })));
    const layer = outline.children.find((node: { kind: string }) => node.kind === 'layer');
    expect(layer.children[0].path).toEqual(['layers', 0, 'objects', 0]);
    const rows = JSON.parse(textOf(await client.callTool({
      name: 'inspect_node', arguments: { path: 'scenes/room.json', node: ['layers', 0, 'objects', 0] }
    })));
    expect(rows.find((row: { key: string }) => row.key === 'x')).toMatchObject({ kind: 'number', unit: 'px', value: 0 });
  });

  it('reloads a clean document changed on disk, and keeps a dirty one', async () => {
    const path = 'scenes/room.json';
    await companion.session.document(path);
    await writeFile(join(root, path), level({ title: 'From disk' }));
    expect((await companion.session.fileChanged(path))?.kind).toBe('reset');
    expect((await companion.session.document(path)).data.title).toBe('From disk');

    await companion.session.edit(path, { label: 'Mine', ops: [{ op: 'set', path: ['title'], value: 'Mine' }] }, { origin: 'editor' });
    await writeFile(join(root, path), level({ title: 'Theirs' }));
    expect((await companion.session.fileChanged(path))?.kind).toBe('conflict');
    expect((await companion.session.document(path)).data.title).toBe('Mine');
    await writeFile(join(root, path), level());
  });
});

describe('the project', () => {
  it('saves a document in canonical form', async () => {
    const project = new Project(root);
    const doc = await project.openScene('scenes/room.json');
    doc.data.title = 'The Room';
    await project.saveScene(doc);
    expect(await readFile(join(root, 'scenes', 'room.json'), 'utf8')).toBe(doc.text);
    expect(doc.dirty).toBe(false);
  });

  it('refuses to save a generated scene over its script', async () => {
    const project = new Project(root);
    const doc = await project.openScene('scenes/lot.json');
    await expect(project.saveScene(doc)).rejects.toThrow(/generated by scripts\/buildLot\.mjs.*read-only/s);
  });
});

describe('what only the serving host can do', () => {
  it('says so instead of pretending, when run over stdio', async () => {
    const run = await client.callTool({ name: 'run_scene', arguments: { path: 'scenes/room.json' } });
    expect(run.isError).toBe(true);
    expect(textOf(run)).toMatch(/running editor/);
    const build = await client.callTool({ name: 'build_project', arguments: {} });
    expect(textOf(build)).toMatch(/running editor/);
    const settled = await client.callTool({ name: 'settle_scene', arguments: { path: 'scenes/room.json' } });
    expect(textOf(settled)).toMatch(/running editor/);
    const shot = await client.callTool({ name: 'screenshot_scene', arguments: { path: 'scenes/room.json' } });
    expect(shot.isError).toBe(true);
    expect(textOf(shot)).toMatch(/running editor/);
    const profiled = await client.callTool({ name: 'profile_scene', arguments: { path: 'scenes/room.json' } });
    expect(profiled.isError).toBe(true);
    expect(textOf(profiled)).toMatch(/running editor/);
  });

  it('profile_scene passes its defaults to the browser and saves the trace it is given', async () => {
    const MEMORY = { totals: { textures: 4096 }, largest: [{ kind: 'textures', label: 'grass 32x32', bytes: 4096 }] };
    const { createServer } = await import('../src/server.ts');
    const asked: unknown[] = [];
    const mcp = createServer(companion.session, {
      profile: async (options) => {
        asked.push(options);
        const profile = { level: 2, frames: 3, hint: null, report: ['3 frames'], slowest: [], memory: MEMORY, ...(options.trace && { trace: { traceEvents: [] } }) };
        return { profile, notes: ['a GPU'] };
      }
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const agent = new Client({ name: 'agent', version: '0' });
    await Promise.all([mcp.connect(serverSide), agent.connect(clientSide)]);
    try {
      const plain = JSON.parse(textOf(await agent.callTool({ name: 'profile_scene', arguments: { path: 'scenes/room.json' } })));
      expect(asked[0]).toMatchObject({ path: 'scenes/room.json', seconds: 3, level: 2 });
      expect(plain).toEqual({ level: 2, frames: 3, hint: null, report: ['3 frames'], slowest: [], memory: MEMORY, notes: ['a GPU'] });

      const traced = JSON.parse(textOf(await agent.callTool({ name: 'profile_scene', arguments: { path: 'scenes/room.json', trace: true, level: 1 } })));
      expect(asked[1]).toMatchObject({ level: 1, trace: true });
      expect(JSON.parse(await readFile(traced.trace, 'utf8'))).toEqual({ traceEvents: [] });
      await rm(traced.trace);
    } finally {
      await agent.close();
    }
  });
});

describe('assets', () => {
  it('lists the project\'s files by kind, with the url a scene names them by', async () => {
    await mkdir(join(root, 'models'), { recursive: true });
    await writeFile(join(root, 'models', 'crate.glb'), 'glb');
    await writeFile(join(root, 'sky.hdr'), 'hdr');
    await mkdir(join(root, 'library', 'sources', 'x'), { recursive: true });
    await writeFile(join(root, 'library', 'sources', 'x', 'raw.gltf'), 'never listed');
    const files = await companion.assets.list();
    expect(files.map((file) => [file.path, file.kind, file.url])).toEqual(expect.arrayContaining([
      ['models/crate.glb', 'model', 'models/crate.glb'],
      ['sky.hdr', 'environment', 'sky.hdr']
    ]));
    expect(files.some((file) => file.path.includes('sources'))).toBe(false);
  });

  it('renders credits from the library: pack, author, licence and link', () => {
    const credits = renderCredits([{
      source: 'polyhaven', type: 'models', id: 'barrel_01', resolution: '2k', name: 'Barrel 01',
      authors: ['Someone'], license: 'CC0', page: 'https://polyhaven.com/a/barrel_01', files: ['library/models/barrel_01.glb']
    }]);
    expect(credits).toContain('| Barrel 01 | Someone | CC0 | https://polyhaven.com/a/barrel_01 |');
    expect(credits).toContain('## Poly Haven');
  });
});

describe('templates', () => {
  it('make a complete project in an empty folder, and refuse one in use', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'm2d-template-'));
    const made = await createProject(join(folder, 'sunny-hop'), '3d', 'Sunny Hop');
    expect(made.name).toBe('Sunny Hop');
    const config = JSON.parse(await readFile(join(made.root, 'm2d.project.json'), 'utf8'));
    expect(config).toMatchObject({ name: 'Sunny Hop', definition: 'game.ts', initialScene: 'level' });
    expect(JSON.parse(await readFile(join(made.root, 'package.json'), 'utf8')).name).toBe('sunny-hop');
    expect(await readFile(join(made.root, 'index.html'), 'utf8')).toContain('<title>Sunny Hop</title>');
    const project = new Project(made.root);
    const scenes = await project.scenes();
    expect(scenes.map((scene) => scene.path).sort()).toEqual(['scenes/level.json', 'scenes/room.json']);
    const doc = await project.openScene('scenes/level.json');
    expect(doc.validate().ok).toBe(true);
    // Both templates boot through bootProject, with no hooks: the scenes say it all.
    expect(await readFile(join(made.root, 'main.ts'), 'utf8')).toContain('bootProject');
    const flat = await createProject(join(folder, 'flat-hop'), '2d');
    const flatProject = new Project(flat.root);
    for (const scene of await flatProject.scenes()) expect((await flatProject.openScene(scene.path)).validate().ok).toBe(true);
    expect((await flatProject.config()).actions).toEqual({ menu: ['Escape'] });
    await expect(createProject(made.root, '2d')).rejects.toThrow(/not empty/);
    await expect(createProject(join(folder, 'other'), 'nope')).rejects.toThrow(/no template/);
    await rm(folder, { recursive: true, force: true });
  });
});

describe('the journal of unsaved edits', () => {
  it('survives the host: a new session over the same files replays the edits, history and all, until a save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm2d-editor-journal-'));
    try {
      await mkdir(join(dir, 'scenes'), { recursive: true });
      await writeFile(join(dir, 'scenes', 'room.json'), level());
      const first = new Companion({ root: dir });
      await first.session.edit('scenes/room.json', { label: 'Move floor', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: 40 }] }, { origin: 'editor' });
      await first.session.edit('scenes/room.json', { label: 'Lift floor', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'y'], value: 9 }] }, { origin: 'agent' });
      await first.session.undo('scenes/room.json', { origin: 'editor' });
      await first.close();

      // The host died. The next one finds the journal and starts where the last left off.
      const second = new Companion({ root: dir });
      const snapshot = await second.session.snapshot('scenes/room.json');
      expect(snapshot.state.dirty).toBe(true);
      expect(snapshot.state.history).toEqual(['Move floor']);
      expect((snapshot.data.layers as Array<{ objects: Array<{ x: number; y: number }> }>)[0]!.objects[0]).toMatchObject({ x: 40, y: 0 });
      // The replayed edit undoes like any other.
      await second.session.undo('scenes/room.json', { origin: 'editor' });
      expect(second.session.isDirty('scenes/room.json')).toBe(false);
      await second.session.redo('scenes/room.json', { origin: 'editor' });
      await second.session.save('scenes/room.json', { origin: 'editor' });
      await second.close();

      // Saved: nothing journaled, and a third host opens a clean document.
      const third = new Companion({ root: dir });
      const clean = await third.session.snapshot('scenes/room.json');
      expect(clean.state.dirty).toBe(false);
      expect(clean.state.history).toEqual([]);
      expect((clean.data.layers as Array<{ objects: Array<{ x: number }> }>)[0]!.objects[0]!.x).toBe(40);
      await third.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('closes after an edit that was still reading its file, and journals nothing more', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm2d-editor-journal-'));
    try {
      await mkdir(join(dir, 'scenes'), { recursive: true });
      await writeFile(join(dir, 'scenes', 'room.json'), level());
      const host = new Companion({ root: dir });
      // Not awaited: the edit is mid-read when the host closes.
      const editing = host.session.edit('scenes/room.json', { label: 'Move floor', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: 40 }] }, { origin: 'editor' });
      await host.close();
      await expect(editing).rejects.toThrow(/session is closed/);

      // And on a document already open, where there is no read to wait for.
      const second = new Companion({ root: dir });
      await second.session.document('scenes/room.json');
      const late = second.session.edit('scenes/room.json', { label: 'Lift floor', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'y'], value: 9 }] }, { origin: 'editor' });
      await second.close();
      await expect(late).rejects.toThrow(/session is closed/);
      await expect(readFile(join(dir, '.m2d', 'journal', 'scenes__room.json'), 'utf8')).rejects.toThrow(/ENOENT/);
      expect(host.session.isDirty('scenes/room.json')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('waits for a read in flight before it is closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm2d-editor-journal-'));
    try {
      await mkdir(join(dir, 'scenes'), { recursive: true });
      await writeFile(join(dir, 'scenes', 'room.json'), level());
      const host = new Companion({ root: dir });
      // The read is held until the test lets go; close must not resolve before it.
      let release!: (text: string) => void;
      const reading = vi.spyOn(host.project, 'readText').mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
      const opening = host.session.document('scenes/room.json').catch(() => null);
      let closed = false;
      const closing = host.close().then(() => { closed = true; });
      await new Promise((tick) => setTimeout(tick, 20));
      expect(closed).toBe(false);
      release(level());
      await closing;
      await opening;
      expect(closed).toBe(true);
      reading.mockRestore();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps an edit that lands while the file is being written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm2d-editor-journal-'));
    try {
      await mkdir(join(dir, 'scenes'), { recursive: true });
      await writeFile(join(dir, 'scenes', 'room.json'), level());
      const host = new Companion({ root: dir });
      const move = (x: number) => host.session.edit('scenes/room.json', { label: `Move ${x}`, ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: x }] }, { origin: 'editor' });
      await move(40);
      const saving = host.session.save('scenes/room.json', { origin: 'editor' });
      await move(80);
      await saving;

      // The file holds what was written; the edit that came after it is
      // still the session's, still dirty, and still journalled.
      expect(JSON.parse(await readFile(join(dir, 'scenes', 'room.json'), 'utf8')).layers[0].objects[0].x).toBe(40);
      expect(host.session.isDirty('scenes/room.json')).toBe(true);
      await host.close();
      const next = new Companion({ root: dir });
      const snapshot = await next.session.snapshot('scenes/room.json');
      expect((snapshot.data.layers as Array<{ objects: Array<{ x: number }> }>)[0]!.objects[0]!.x).toBe(80);
      expect(snapshot.state.dirty).toBe(true);
      await next.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is dropped when the file changed underneath it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm2d-editor-journal-'));
    try {
      await mkdir(join(dir, 'scenes'), { recursive: true });
      await writeFile(join(dir, 'scenes', 'room.json'), level());
      const first = new Companion({ root: dir });
      await first.session.edit('scenes/room.json', { label: 'Move floor', ops: [{ op: 'set', path: ['layers', 0, 'objects', 0, 'x'], value: 40 }] }, { origin: 'editor' });
      await first.close();
      await writeFile(join(dir, 'scenes', 'room.json'), level({ title: 'edited elsewhere' }));
      const second = new Companion({ root: dir });
      const snapshot = await second.session.snapshot('scenes/room.json');
      expect(snapshot.state.dirty).toBe(false);
      expect(snapshot.state.history).toEqual([]);
      await second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('settling', () => {
  const report = (objects: Rest[], errors: string[] = []): RunReport => ({ ticks: 120, seconds: 0, objects, removed: [], spawned: 0, errors });
  const crate = (fields: Partial<Rest> = {}): Rest => ({ id: 'floor', bodyType: 'dynamic', x: 5, y: 42, moved: 42, ...fields });

  it('writes where the run left dynamic bodies, as one labelled edit, and nothing when nothing moved', async () => {
    const path = 'scenes/room.json';
    const before = (await companion.session.snapshot(path)).state.undo;
    let asked = 0;
    const run = async (_data: Record<string, unknown>, ticks: number) => { asked = ticks; return report([crate()]); };
    const settled = await settle(companion.session, run, path, { seconds: 1 }, { origin: 'agent' });
    expect(asked).toBe(60);
    expect(settled?.moved).toEqual(['floor']);
    const doc = await companion.session.document(path);
    expect(structure.valueAt(doc.data, ['layers', 0, 'objects', 0])).toMatchObject({ x: 5, y: 42 });
    expect((await companion.session.snapshot(path)).state.undo).toBe('Settle 1 object (agent)');
    await companion.session.undo(path, { origin: 'agent' });

    expect(await settle(companion.session, async () => report([crate({ bodyType: 'static' })]), path, {}, { origin: 'agent' })).toBeNull();
    await expect(settle(companion.session, async () => report([crate()], ['boom']), path, {}, { origin: 'agent' })).rejects.toThrow(/logged errors.*boom/);
    expect((await companion.session.snapshot(path)).state.undo).toBe(before);
  });
});
