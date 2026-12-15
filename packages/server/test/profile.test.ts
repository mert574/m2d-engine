import { describe, it, expect, afterEach } from 'vitest';
import { averageProfile, profileReport, profileTrace } from 'm2d-engine';
import { startServer, joinAs, rawSocket, until } from './helpers.ts';
import type { ServerOptions } from '../src/index.ts';
import type { MatchHost } from '../src/index.ts';

/** A match records its ticks only when asked, and the capture reads like the browser's. */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function serving(fixture: string, options: Partial<ServerOptions> = {}) {
  const env = await startServer(fixture, options);
  cleanup.push(() => env.stop());
  const join = async (player: string, match = 'm1') => {
    const client = await joinAs(env, player, { match });
    cleanup.push(() => client.leave());
    return client;
  };
  return { env, join };
}

async function playing(fixture: string, match = 'm1'): Promise<MatchHost> {
  const { env, join } = await serving(fixture);
  await join('ann', match);
  return until(() => env.server.matches.get(match));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a capture from the server', () => {
  it('names a slow constraint planted in a running match', async () => {
    const host = await playing('slowMatch');
    const snapshot = await host.capture({ ticks: 30, level: 2 });
    expect(snapshot.frames).toHaveLength(30);
    const rows = averageProfile(snapshot)!.rows.filter(({ table }) => table === 'tick: constraints');
    const slowest = rows.sort((a, b) => b.value - a.value)[0]!;
    expect(slowest.name).toBe('Sluggish');
    expect(slowest.count).toBeCloseTo(1);
    expect(slowest.value).toBeGreaterThanOrEqual(1);
    expect(profileReport(snapshot).find((line) => line.includes('Sluggish'))).toMatch(/tick: constraints/);
  });

  it('times replication and how late each tick began, and exports as a trace', async () => {
    const host = await playing('arenaMatch');
    const snapshot = await host.capture({ ticks: 20 });
    expect(snapshot.level).toBe(1);
    expect(snapshot.sources.counters['tick late']).toMatchObject({ unit: 'ms' });
    for (const frame of snapshot.frames) {
      expect(frame.counters['tick late']).toBeGreaterThanOrEqual(0);
      // The arena match sends state every tick.
      expect(frame.zones.map(({ name }) => name)).toEqual(expect.arrayContaining(['tick', 'replicate']));
    }
    const late = await (await playing('slowMatch', 'late')).capture({ ticks: 20 });
    // Each tick takes 25 ms of a 16.7 ms step, so all but the first are behind.
    expect(late.frames.filter((frame) => frame.counters['tick late']! > 5).length).toBeGreaterThan(15);
    const { traceEvents } = profileTrace(snapshot);
    expect(traceEvents.filter(({ name, ph }) => name === 'replicate' && ph === 'X')).toHaveLength(20);
  });

  it('records nothing between captures, and the match ticks on', async () => {
    const host = await playing('arenaMatch');
    await until(() => host.stats.tick > 0);
    expect(host.stats.recording).toBe(false);
    const asked = host.capture({ ticks: 60 });
    await until(() => host.stats.recording);
    const first = await asked;
    const tick = host.stats.tick;
    await until(() => host.stats.tick >= tick + 30);
    expect(host.stats.recording).toBe(false);
    const second = await host.capture({ ticks: 1 });
    expect(second.frames).toHaveLength(1);
    expect(second.frames[0]!.frame).toBeGreaterThan(first.frames.at(-1)!.frame + 15);
    expect(host.ended).toBe(false);
  });

  it('answers a capture asked for during one with that one, and refuses what it cannot record', async () => {
    const host = await playing('arenaMatch');
    const asked = host.capture({ ticks: 10 });
    expect(host.capture({ ticks: 99 })).toBe(asked);
    expect((await asked).frames).toHaveLength(10);
    await expect(host.capture({ ticks: 0 })).rejects.toThrow(/whole number from 1 to 300/);
    await expect(host.capture({ ticks: 301 })).rejects.toThrow(/whole number from 1 to 300/);
    await expect(host.capture({ level: 0 as 1 })).rejects.toThrow(/level must be 1 or 2/);
  });

  it('a capture still running when the match stops is refused, not left waiting', async () => {
    const host = await playing('arenaMatch');
    const asked = host.capture({ ticks: 300 });
    const refused = expect(asked).rejects.toThrow(/ended before its capture/);
    await host.stop();
    await refused;
  });
});

describe('a server with debug on', () => {
  it('records every tick and sends its profile only to a player who asks, until they stop', async () => {
    const { env, join } = await serving('slowMatch', { debug: true });
    const ann = await join('ann');
    const bob = await join('bob');
    const host = await until(() => env.server.matches.get('m1'));
    expect(ann.net.server.offered).toBe(true);
    await until(() => host.stats.recording);

    ann.net.watchServer(true);
    await until(() => ann.net.server.report.some((line) => line.includes('Sluggish')));
    const { server } = ann.net;
    expect(server.ticks.length).toBeGreaterThan(0);
    // State goes out every other tick in this match.
    expect(server.ticks.every(({ zones }) => 'tick' in zones)).toBe(true);
    expect(server.ticks.some(({ zones }) => 'replicate' in zones)).toBe(true);
    expect(server.ticks.at(-1)!.ms).toBeGreaterThanOrEqual(1);
    expect(bob.net.server.ticks).toEqual([]);

    ann.net.watchServer(false);
    await wait(1500);
    expect(ann.net.server.ticks).toEqual([]);
  });

  it('keeps recording after a capture', async () => {
    const { env, join } = await serving('arenaMatch', { debug: true });
    await join('ann');
    const host = await until(() => env.server.matches.get('m1'));
    expect((await host.capture({ ticks: 5 })).frames).toHaveLength(5);
    await wait(500);
    expect(host.stats.recording).toBe(true);
  });
});

describe('a server with debug off, as by default', () => {
  it('offers nothing and sends nothing, even to a client that asks anyway', async () => {
    const { env, join } = await serving('arenaMatch');
    const ann = await join('ann');
    expect(ann.net.server.offered).toBe(false);
    ann.net.watchServer(true);
    const raw = rawSocket(env.url, { ticket: env.ticket('bob') });
    const ws = await raw.opened;
    await until(() => raw.messages.some(({ t }) => t === 'welcome'));
    expect(raw.messages.find(({ t }) => t === 'welcome')).not.toHaveProperty('debug');
    ws.send(JSON.stringify({ t: 'debug', m: true }));
    await wait(1500);
    expect(raw.messages.some(({ t }) => t === 'debug')).toBe(false);
    expect(ann.net.server.ticks).toEqual([]);
    expect(env.server.matches.get('m1')!.stats.recording).toBe(false);
    ws.close();
  });
});

