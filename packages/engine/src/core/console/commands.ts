/**
 * Console commands: the verbs next to the cvars' nouns.
 *
 * A command is a name, a one-line description and a `run(args, io)`. The
 * `io` the console hands in has `print`/`warn`/`error`, so a command's
 * output lands in the scrollback it was typed into rather than the browser
 * console.
 *
 * ## One input line, Source's grammar
 *
 * `execute` resolves a line the way Quake-family consoles do, because that
 * grammar is pure muscle memory for anyone who opens a console at all:
 *
 *   help                 a command runs
 *   cl_showfps           a bare cvar prints its value
 *   cl_showfps 0         a cvar followed by a value sets it
 *
 * Commands win a name collision with cvars, which cannot happen anyway
 * while both follow the naming conventions.
 */

import { profileReport } from '../profiler/report.ts';
import { costReport } from '../profiler/costs.ts';
import { profileTrace } from '../profiler/trace.ts';
import { downloadText } from '../download.ts';
import { memoryReport } from '../renderers/gpuMemory.ts';
import { positionText } from '../ui/performanceStats.ts';
import type { CVarEntry, CVarRegistry, CVarValue } from './cvars.ts';
import type { Entity } from '../entity.ts';
import type { M2D } from '../m2d.ts';
import type { ProfilerLevel } from '../profiler/profiler.ts';

/** Where a command's output goes. */
export interface CommandIO {
  print(text: string): void;
  warn(text: string): void;
  error(text: string): void;
  /** Empties the scrollback, where there is one. */
  clear?(): void;
}

/** What a command does, and how `help` describes it. */
export interface CommandDefinition {
  description?: string;
  /** Shown by `help <name>`; the name by default. */
  usage?: string;
  run(args: string[], io: CommandIO): void;
}

/** A registered command. */
export interface Command extends Required<CommandDefinition> {
  name: string;
}

/** The player with the collision mask `noclip` puts back. */
type NoclipEntity = Entity & { noclipMask?: number };

/**
 * Split a line into arguments, honouring double quotes, so
 * `echo "two words"` is two tokens: `echo` and `two words`.
 */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const pattern = /"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    out.push(match[1] ?? match[2]!);
  }
  return out;
}

export class CommandRegistry {
  cvars: CVarRegistry;
  commands: Map<string, Command>;

  constructor(cvars: CVarRegistry) {
    this.cvars = cvars;
    this.commands = new Map();
  }

  /** Register a command. */
  register(name: string, definition: CommandDefinition): void {
    if (this.commands.has(name)) throw new Error(`command '${name}' is already registered`);
    this.commands.set(name, {
      name,
      description: definition.description ?? '',
      usage: definition.usage ?? name,
      run: definition.run
    });
  }

  has(name: string): boolean {
    return this.commands.has(name);
  }

  /** Names, sorted, optionally filtered like `CVarRegistry.list`. */
  list(filter = ''): string[] {
    const needle = filter.toLowerCase();
    return [...this.commands.keys()]
      .filter((name) => {
        if (!needle) return true;
        const entry = this.commands.get(name)!;
        return name.toLowerCase().includes(needle) ||
          entry.description.toLowerCase().includes(needle);
      })
      .sort();
  }

  /** Run one input line. */
  execute(line: string, io: CommandIO): void {
    const [name, ...args] = tokenize(line);
    if (!name) return;

    const command = this.commands.get(name);
    if (command) {
      try {
        command.run(args, io);
      } catch (error) {
        io.error(messageOf(error));
      }
      return;
    }

    if (this.cvars.has(name)) {
      try {
        if (args.length === 0) {
          const entry = this.cvars.describe(name)!;
          io.print(`${name} = ${format(this.cvars.get(name))}` +
            (entry.description ? `  — ${entry.description}` : ''));
        } else {
          const value = this.cvars.set(name, args.join(' '));
          io.print(`${name} = ${format(value)}`);
        }
      } catch (error) {
        io.error(messageOf(error));
      }
      return;
    }

    io.error(`unknown command '${name}' — try 'help' or 'find ${name}'`);
  }

  /**
   * Completions for a partial first token: commands and cvars that extend
   * it, sorted. For a later token there is nothing general to offer.
   */
  complete(line: string): { completions: string[]; prefix: string } {
    const tokens = tokenize(line);
    const atFirstWord = tokens.length <= 1 && !line.endsWith(' ');
    if (!atFirstWord) {
      // Completing a value: offer a string cvar's choices.
      const [name] = tokens;
      const entry = this.cvars.describe(name ?? '');
      if (entry?.choices) {
        const partial = tokens[1] ?? '';
        return {
          completions: entry.choices.filter((choice) => choice.startsWith(partial)),
          prefix: partial
        };
      }
      return { completions: [], prefix: '' };
    }

    const prefix = tokens[0] ?? '';
    const names = [
      ...this.list().filter((name) => name.startsWith(prefix)),
      ...this.cvars.list().filter((name) => name.startsWith(prefix))
    ].sort();
    return { completions: names, prefix };
  }
}

/** Register the commands every game gets. */
export function registerBuiltins(commands: CommandRegistry, game: M2D): void {
  const cvars = commands.cvars;

  commands.register('help', {
    description: 'List commands, or explain one',
    usage: 'help [name]',
    run(args, io) {
      if (args[0]) {
        const command = commands.commands.get(args[0]);
        const cvar = cvars.describe(args[0]);
        if (command) io.print(`${command.usage}  — ${command.description}`);
        else if (cvar) io.print(describeCvar(cvar, cvars));
        else io.error(`no command or cvar named '${args[0]}'`);
        return;
      }
      io.print('commands: ' + commands.list().join(', '));
      io.print("cvars: type 'cvars' to list, '<name>' to read, '<name> <value>' to set");
    }
  });

  commands.register('net', {
    description: 'The connection: who, how fast, how far behind and how often corrected',
    usage: 'net',
    run(args, io) {
      const net = game.net;
      if (!net) {
        io.print('not connected. A game plays online by connecting with NetClient.connect; see docs/guide/multiplayer');
        return;
      }
      const stats = net.stats;
      const view = net.view;
      const predictor = net.predictor;
      const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
      io.print(`player      ${net.you}`);
      io.print(`state       ${net.closed ? `closed (${net.closed.code} ${net.closed.reason || ''})` : net.open ? 'open' : 'closing'}`);
      io.print(`tick        server ${net.serverTick} · ${net.tickRate} Hz · state every ${net.sendEvery} tick(s)`);
      io.print(`rtt         ${Math.round(net.rtt)} ms`);
      io.print(`lead        ${net.lead} ticks · input arrived ${net.gate.margin ?? '—'} ticks early`);
      io.print(`gate        ${net.gate.late} late · ${net.gate.missed} missed · ${net.gate.early} early`);
      io.print(`drawing     ${view ? `${view.delay} ticks behind (${view.extraDelay} extra) · render tick ${view.renderTick === null ? '—' : view.renderTick.toFixed(1)}` : '—'}`);
      io.print(`tracks      ${view ? view.tracks.size : 0} entities interpolated`);
      io.print(`prediction  ${predictor ? (predictor.entity ? `on, entity #${predictor.entity.netId}` : 'on, nothing to predict') : 'off'}`);
      if (predictor) {
        io.print(`corrections ${predictor.corrections} · last ${predictor.lastError.toFixed(2)} px · history ${predictor.history.size} ticks`);
      }
      io.print(`traffic     in ${kb(stats.bytesIn)} (${(stats.inRate / 1024).toFixed(1)} KB/s) · out ${kb(stats.bytesOut)} (${(stats.outRate / 1024).toFixed(1)} KB/s)`);
      io.print(`messages    ${stats.messagesIn} in · ${stats.messagesOut} out · ${stats.hidden} hidden by interest`);
      void args;
    }
  });

  commands.register('prof_print', {
    description: 'Print what the recorded frames spent their time on; set prof 1 or 2 first',
    run(_args, io) {
      const { profiler } = game;
      if (profiler.level === 0) {
        io.print("nothing is recorded. Type 'prof 1', or 'prof 2' for the cost of each class, play a little, then 'prof_print'");
        return;
      }
      const lines = profileReport(profiler.snapshot());
      if (!lines.length) io.print('no frame is recorded yet');
      for (const line of lines) io.print(line);
    }
  });

  let capturing = false;
  commands.register('prof_capture', {
    description: 'Record the next frames from empty and freeze, ready for prof_print or prof_export',
    usage: 'prof_capture [frames]',
    run(args, io) {
      const { profiler } = game;
      if (capturing) return io.error('prof_capture is already recording');
      const frames = args[0] === undefined ? profiler.capacity : Number(args[0]);
      if (!(Number.isInteger(frames) && frames >= 1 && frames <= profiler.capacity)) return io.error(`frames must be a whole number from 1 to ${profiler.capacity}`);
      const level = Math.max(1, profiler.level) as ProfilerLevel;
      profiler.unfreeze();
      profiler.level = 0;
      profiler.level = level;
      capturing = true;
      io.print(`recording ${frames} frames at level ${profiler.level}`);
      game.framesDrawn(frames).then(() => {
        capturing = false;
        profiler.freeze();
        io.print(`captured ${profiler.snapshot().frames.length} frames; prof_print reads them, prof_export saves a trace, prof_freeze 0 records again`);
      });
    }
  });

  commands.register('prof_export', {
    description: 'Save the recorded frames as a trace that Perfetto (ui.perfetto.dev) or Chrome DevTools opens',
    usage: 'prof_export [file name]',
    run(args, io) {
      const snapshot = game.profiler.snapshot();
      if (!snapshot.frames.length) return io.error("nothing is recorded; type 'prof_capture' first");
      const name = args[0] ?? `m2d-profile-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      if (!downloadText(name, JSON.stringify(profileTrace(snapshot)))) return io.error('prof_export needs a page to save from');
      io.print(`saved ${snapshot.frames.length} frames as ${name}; open it at ui.perfetto.dev`);
    }
  });

  commands.register('prof_memory', {
    description: 'Print the GPU memory the renderer holds, by kind, and its largest items',
    usage: 'prof_memory [items]',
    run(args, io) {
      const count = args[0] === undefined ? 10 : Number(args[0]);
      if (!(Number.isInteger(count) && count >= 0)) return io.error('items must be a whole number');
      for (const line of memoryReport(game.renderer.memory, count)) io.print(line);
    }
  });

  let measuring = false;
  commands.register('prof_costs', {
    description: 'Measure what each rendering feature costs this scene, switching each off and on with the game paused',
    usage: 'prof_costs [rounds]',
    run(args, io) {
      if (measuring) return io.error('prof_costs is already measuring');
      const rounds = args[0] === undefined ? undefined : Number(args[0]);
      if (rounds !== undefined && !(rounds >= 3)) return io.error('rounds must be a number of at least 3');
      measuring = true;
      io.print(`measuring ${game.renderSwitches.length + 1} features; the game is paused until it is done`);
      game.measureCosts({ rounds }).then(
        (table) => { for (const line of costReport(table)) io.print(line); },
        (error: unknown) => io.error(`prof_costs failed: ${error instanceof Error ? error.message : String(error)}`)
      ).finally(() => { measuring = false; });
    }
  });

  commands.register('find', {
    description: 'Search commands and cvars by name or description',
    usage: 'find <text>',
    run(args, io) {
      const needle = args.join(' ');
      if (!needle) return io.error('find what?');
      const hits = [
        ...commands.list(needle).map((name) => `${name}  — ${commands.commands.get(name)!.description}`),
        ...cvars.list(needle).map((name) => describeCvar(cvars.describe(name)!, cvars))
      ];
      if (hits.length === 0) return io.print(`nothing matches '${needle}'`);
      for (const hit of hits) io.print(hit);
    }
  });

  commands.register('cvars', {
    description: 'List every cvar and its current value',
    usage: 'cvars [filter]',
    run(args, io) {
      for (const name of cvars.list(args.join(' '))) {
        io.print(describeCvar(cvars.describe(name)!, cvars));
      }
    }
  });

  commands.register('set', {
    description: 'Set a cvar (same as typing the cvar and a value)',
    usage: 'set <cvar> <value>',
    run(args, io) {
      if (args.length < 2) return io.error('usage: set <cvar> <value>');
      const value = cvars.set(args[0]!, args.slice(1).join(' '));
      io.print(`${args[0]} = ${format(value)}`);
    }
  });

  commands.register('toggle', {
    description: 'Flip a boolean cvar',
    usage: 'toggle <cvar>',
    run(args, io) {
      if (!args[0]) return io.error('usage: toggle <cvar>');
      io.print(`${args[0]} = ${format(cvars.toggle(args[0]))}`);
    }
  });

  commands.register('reset', {
    description: 'Return a cvar to its default',
    usage: 'reset <cvar>',
    run(args, io) {
      if (!args[0]) return io.error('usage: reset <cvar>');
      io.print(`${args[0]} = ${format(cvars.reset(args[0]))}`);
    }
  });

  commands.register('echo', {
    description: 'Print its arguments',
    usage: 'echo <text>',
    run(args, io) {
      io.print(args.join(' '));
    }
  });

  commands.register('clear', {
    description: 'Clear the scrollback',
    run(_args, io) {
      io.clear?.();
    }
  });

  commands.register('noclip', {
    description: "Toggle the player's collisions off, so it walks through walls (and, in a game that honours entity.noclip, flies)",
    usage: 'noclip',
    run(_args, io) {
      const player = game.player as NoclipEntity | null;
      if (!player) return io.error('no player entity');
      const on = !player.noclip;
      player.noclip = on;
      if (on) {
        player.noclipMask = player.body.collisionFilter.mask;
        player.body.setCollisionFilter({ mask: 0 });
      } else {
        player.body.setCollisionFilter({ mask: player.noclipMask ?? 0xFFFF });
      }
      io.print(`noclip ${on ? 'on' : 'off'}`);
    }
  });

  commands.register('teleport', {
    description: 'Move the player to a point, at rest: x y in 2D, x y z in 3D, as the readout\'s pos line (cl_showpos) shows it. For testing: it moves the body outside the tick',
    usage: 'teleport <x> <y> [z]',
    run(args, io) {
      const body = game.player?.body;
      if (!body) return io.error('no player entity');
      const axes = 'z' in body.position ? ['x', 'y', 'z'] : ['x', 'y'];
      const values = args.map(Number);
      if (values.length !== axes.length || values.some((value) => !Number.isFinite(value))) {
        return io.error(`usage: teleport ${axes.map((axis) => `<${axis}>`).join(' ')}`);
      }
      const [x, y, z] = values as [x: number, y: number, z?: number];
      const point = { x, y, ...(z !== undefined && { z }) };
      body.setPosition(point);
      body.setVelocity({ x: 0, y: 0 });
      io.print(`teleported to ${positionText(point)}`);
    }
  });

  commands.register('scenes', {
    description: 'List registered scenes',
    run(_args, io) {
      const manager = game.sceneManager;
      const loaded = [...manager.scenes.keys()];
      const pending = manager.scenesToLoad.map((scene) => scene.name);
      const current = manager.getCurrentScene()?.config?.name;
      for (const name of [...new Set([...loaded, ...pending])].sort()) {
        io.print(`${name === current ? '> ' : '  '}${name}`);
      }
    }
  });

  commands.register('scene', {
    description: 'Switch to a scene',
    usage: 'scene <name>',
    run(args, io) {
      if (!args[0]) return io.error('usage: scene <name>');
      game.sceneManager.switchTo(args[0])
        .then(() => io.print(`switched to '${args[0]}'`))
        .catch((error) => io.error(messageOf(error)));
    }
  });

  commands.register('entities', {
    description: 'Count the live entities, by actor',
    run(_args, io) {
      const counts = new Map<string, number>();
      for (const entity of game.entities) {
        const key = entity.constructor?.name ?? 'Entity';
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      if (counts.size === 0) return io.print('no entities');
      for (const [key, count] of [...counts].sort()) io.print(`${count}  ${key}`);
    }
  });
}

/** A thrown value, as a line of output. */
function messageOf(error: unknown): string {
  return String((error as Error | undefined)?.message ?? error);
}

function describeCvar(entry: CVarEntry, cvars: CVarRegistry): string {
  const range = entry.type === 'number' && (entry.min !== undefined || entry.max !== undefined)
    ? ` [${entry.min ?? ''}..${entry.max ?? ''}]`
    : entry.choices ? ` (${entry.choices.join('|')})` : '';
  return `${entry.name} = ${format(cvars.get(entry.name))}${range}` +
    (entry.description ? `  — ${entry.description}` : '');
}

function format(value: CVarValue): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  return String(value);
}
