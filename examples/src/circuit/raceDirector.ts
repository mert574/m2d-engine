/**
 * The race director: the circuit's own actor, placed once in its scene.
 *
 * A session on a map is a sequence of *rounds*. A round starts from the
 * grid with fresh cones and barrels, every oil slick the session has
 * accumulated, gates and traffic rebuilt at phase zero, and a 3-2-1
 * countdown. That rebuild is what makes a round a deterministic unit: the
 * recorder captures a round's inputs from the green light, and a replay is
 * just another round driven by the recording instead of the keyboard.
 *
 * Laps run inside a round: crossing the finish line arms the clock, three
 * checkpoints in order validate the lap, the next crossing scores it. The
 * clock is `game.time.steps` — ticks, not wall time — so a lap time means
 * the same thing on every machine.
 *
 * The props a round rebuilds are the scene's own: the objects of its
 * `props` layer, materialised again from the file each time, so what a
 * round starts from is what the editor shows and a person can move.
 *
 * Its three director keys — restart, replay, menu — are read from the
 * live keyboard rather than the tick's input, because during a replay the
 * tick's input *is* the recording, and the player must still be able to
 * stop watching it. They go through `game.actions`, so rebinding holds.
 */
import { Entity, type ActorOptions, type Camera, type M2D, type Timer, type ActorBody, type ActorSprite } from 'm2d-engine';
import type { PhysicsWorld2D } from 'm2d-engine/physics';
import { s, type ObjectConfig } from 'm2d-engine/schema';
import type { TextureSource } from 'm2d-engine/renderers';
import { RaceCar, GhostCar, CAR, type Barrel, type Checkpoint, type IceStretch, type Spill, type SurfaceAt } from './actors.ts';
import { Recorder, Player, saveBest, loadBest, raceSignature, type BestLap, type Recording } from './replay.ts';
import { trackFor, WALL_THICKNESS, type Track } from './track.ts';
import { marksFor } from './road.ts';
import { chosenCar, carById, type Car } from './cars.ts';
import { CarControl } from 'm2d-kit/controls';

/** A crossing for the HUD, in ticks: the checkpoint (null at the line), its time and the gap to the best lap's. */
interface Split { index: number | null; ticks: number; delta: number | null; step: number }

/** Seconds of countdown before the inputs go live: 3 · 2 · 1 · GO. */
const COUNTDOWN_SECONDS = 3.2;

/** The scene layer a round rebuilds: the cones, barrels, gates and the rest. */
const PROPS_LAYER = 'props';

/** Session-wide oil: map name -> spills. Survives rounds, not reloads. */
const sessionSpills = new Map<string, Spill[]>();

export class RaceDirector extends Entity {
  /** Logic nobody sees but its ghost car: slate, in the editor and under r_showtools. */
  static override tool = { color: '#94a3b8', label: 'director' };
  static override properties = {
    path: s.ref('path', { initial: 'road', description: 'The centreline laps are measured along' }),
    cars: s.record(s.ref('image'), { description: 'The cars that may be driven, by the sprite name cars.js gives them' }),
    ghost: s.ref('image', { description: 'The personal-best ghost' }),
    roadGrip: s.number({ positive: true, initial: 1, description: 'Grip of the asphalt itself: 1 dry, less in the rain' }),
    pace: s.number({ positive: true, initial: 1, description: 'How much faster than the base car this circuit is driven: scales top speed and acceleration' }),
    countdown: s.number({ positive: true, initial: 3.2, unit: 's', description: 'Held on the grid before the inputs go live' })
  };

  override name = 'RaceDirector';
  roadPath: string;
  art: Record<string, TextureSource | null>;
  ghost: GhostCar;
  roadGrip: number;
  pace: number;
  countdownSeconds: number;
  carSpec: Car;
  /** The car driving this round: the chosen one, or a replay's. */
  activeCar: Car;
  /** Every car pose since the green light, for the PB ghost. */
  roundFrames: number[];
  car: RaceCar | null;
  roundEntities: Entity[];
  timers: Timer[];
  track: Track | null;
  mode: 'countdown' | 'live' | 'replay' | 'done';
  recorder: Recorder | null;
  /** The recording driving this round, when one is: not the entity's owning player. */
  playback: Player | null;
  /** What the HUD is showing, and whether it stays up. */
  announcement: string;
  declare fadeTimer?: Timer | null;
  /** A quiet line at the top of the HUD: that a replay is driving, and how it ended. */
  tag: string;
  declare lastVerdict?: string;
  /** A white flash, decayed per frame; the scene binds the post effect to it. */
  flash: number;
  best: BestLap | null;
  declare signature?: string;
  declare roundSpills?: Spill[];
  lastLapTicks: number | null;
  lapStartStep: number | null;
  nextCheckpoint: number;
  lapSplits: number[];
  /** The last checkpoint crossed, for the HUD: its time and how it stands against the best lap's. */
  split: Split | null;
  lapFrames: number[];
  wrongWayFor: number;
  stopListening: (() => void) | null;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof RaceDirector> = {}) {
    super(body, sprite, game);
    // The director stands in the world without being part of it; what it
    // draws is the ghost, over the road and under the barriers.
    body.setCollisionFilter({ category: 0, mask: 0 });
    this.zIndex = 2;

    this.roadPath = options.path ?? 'road';
    this.art = options.cars ?? {};
    this.ghost = new GhostCar(game, options.ghost ?? null);
    this.roadGrip = options.roadGrip ?? 1;
    this.pace = options.pace ?? 1;
    this.countdownSeconds = options.countdown ?? COUNTDOWN_SECONDS;

    this.carSpec = chosenCar(game);
    this.activeCar = this.carSpec;
    this.roundFrames = [];

    this.car = null;
    this.roundEntities = [];
    this.timers = [];
    this.track = null;

    this.mode = 'countdown';
    this.recorder = null;
    this.playback = null;

    this.announcement = '';
    this.tag = '';
    this.flash = 0;

    this.best = null;
    this.lastLapTicks = null;
    this.lapStartStep = null;
    this.nextCheckpoint = 0;
    this.lapSplits = [];
    this.split = null;
    this.lapFrames = [];
    this.wrongWayFor = 0;
    this.stopListening = null;
  }

  /** The circuit this director is on: its scene's name. */
  get circuit(): string {
    return this.game.sceneManager.getCurrentScene()?.config.name ?? 'circuit';
  }

  /** How many checkpoints a lap must take in order, as the scene placed them. */
  get checkpoints(): number {
    return this.roundEntities.filter((entity) => entity.name === 'Checkpoint' && !(entity as Checkpoint).finish).length;
  }

  get spills(): Spill[] {
    const name = this.circuit;
    if (!sessionSpills.has(name)) sessionSpills.set(name, []);
    return sessionSpills.get(name)!;
  }

  /** A line for the HUD; `sticky` keeps it up until the next one. */
  announce(text: string, sticky = false): void {
    this.announcement = text;
    this.fadeTimer?.cancel();
    this.fadeTimer = sticky ? null
      : this.game.time.after(2.2, () => { this.announcement = ''; }, { unscaled: true });
  }

  get lapTicks(): number | null {
    return this.lapStartStep === null ? null : this.game.time.steps - this.lapStartStep;
  }

  /** Seconds, from ticks — the only clock a lap time is ever derived from. */
  ticksToSeconds(ticks: number): number {
    return ticks * this.game.time.fixedTimestep;
  }

  // === Round lifecycle ===

  /**
   * Tear down and rebuild the round.
   * @param replay - A stored best to play back instead of driving
   */
  newRound(replay: Recording | null = null): void {
    const { game } = this;

    this.playback?.stop();
    this.playback = null;
    for (const cancel of this.timers) cancel.cancel?.();
    this.timers = [];
    // Everything the props layer stands for goes, whoever built it: on the
    // first round that is what the scene itself placed at load, and after
    // it what the last round rebuilt. Missing the scene's own was two of
    // every prop on the road, and two gates sweeping it.
    const scene = game.sceneManager.getCurrentScene();
    for (const object of this.#propObjects()) this.#retire(scene?.entitiesById.get(object.id));
    for (const entity of this.roundEntities) this.#retire(entity);
    this.roundEntities = [];
    this.ghost.stop();

    // A fresh physics world per round. Removing and re-adding bodies leaves
    // Rapier's internal state behind, and a replay in a world that has
    // already run a round drifts from the lap it reproduces.
    //
    // What the scene keeps across rounds — the road, this director — goes
    // back in, in the file's order rather than whatever order the entity
    // set happens to be in: bodies enter the solver in the same order every
    // round, which is half of why a replay reproduces its lap.
    game.physics.reset();
    for (const object of this.#standingObjects()) {
      const entity = scene?.entitiesById.get(object.id);
      if (entity && !entity.dead) game.physics.add(entity.body);
    }
    this.#buildWalls();

    this.mode = 'countdown';
    this.tag = '';
    this.roundSpills = (replay ? replay.spills : this.spills).map((spill) => ({ ...spill }));
    this.roundFrames = [];
    this.activeCar = (replay?.car && carById(replay.car)) || this.carSpec;
    this.lapStartStep = null;
    this.nextCheckpoint = 0;
    this.lapSplits = [];
    this.split = null;
    this.lapFrames = [];
    this.wrongWayFor = 0;

    // Hold the wheel until the green light: an empty snapshot source means
    // the simulation sees no keys, in live rounds and replays alike.
    game.input.setSnapshotSource(() => null);

    this.#buildProps(this.roundSpills);
    this.#spawnCar();

    const beep = (n: number) => () => {
      this.announce(n > 0 ? String(n) : 'GO', n > 0);
      this.game.soundManager.playSound(n > 0 ? 'count' : 'go');
      if (n === 0) this.#greenLight(replay);
    };
    for (let n = 3; n >= 0; n--) {
      this.timers.push(game.time.after(this.countdownSeconds - 0.2 - n, beep(n)));
    }
  }

  /** Take an entity out of the world for good. */
  #retire(entity: Entity | undefined): void {
    if (entity && !entity.dead) this.game.removeEntity(entity);
  }

  /** The objects of the scene's `props` layer: what a round is built from. */
  #propObjects(): ObjectConfig[] {
    const layers = this.game.sceneManager.getCurrentScene()?.config.layers ?? [];
    return layers.find((layer) => layer.name === PROPS_LAYER)?.objects ?? [];
  }

  /** The objects that stand for the whole visit: the road, this director. */
  #standingObjects(): ObjectConfig[] {
    const layers = this.game.sceneManager.getCurrentScene()?.config.layers ?? [];
    return layers.filter((layer) => layer.name !== PROPS_LAYER).flatMap((layer) => layer.objects ?? []);
  }

  /** The barriers: a static box per wall piece, into the fresh world. */
  #buildWalls(): void {
    for (const wall of this.track!.walls) {
      this.game.physics.add((this.game.physics as PhysicsWorld2D).createBox({
        x: wall.x, y: wall.y,
        width: wall.length, height: WALL_THICKNESS,
        angle: wall.angle, bodyType: 'static',
        // Barely any bounce: a wall takes the speed a hit costs, it does
        // not hand it back as a shove into the road.
        friction: 0.05, restitution: 0.05
      }));
    }
  }

  #greenLight(replay: Recording | null): void {
    const game = this.game;
    // Held on the grid through the countdown; from here the car drives itself.
    this.car!.drive.autoThrottle = true;
    // The personal-best ghost sets off with you every live round; under a
    // replay of that very lap it would only sit on top of the car.
    if (!replay && this.best?.ghost?.length) this.ghost.start(this.best.ghost);
    if (replay) {
      this.mode = 'replay';
      this.playback = new Player(game, replay.inputs, replay.checks);
      this.playback.car = this.car;
      this.tag = 'replay · the recording is driving · Enter stops it';
    } else {
      this.mode = 'live';
      game.input.setSnapshotSource(null);
      this.recorder = new Recorder(game, this.car!);
    }
  }

  #spawnCar(): void {
    const { game, track } = this;
    const scene = game.sceneManager.getCurrentScene()!;
    // On the grid: the circuit's spawn point (a car-length short of the
    // line, so the lap arms as the nose crosses it), facing the way the
    // road runs there.
    const grid = scene.freeSpawnPoint();
    if (!grid) throw new Error(`circuit '${scene.config.name}': place a SpawnPoint on the grid, where the car starts`);
    const at = grid.body.position;
    const road = track!.samples[track!.nearest(at.x, at.y)]!;
    const body = (game.physics as PhysicsWorld2D).createBox({
      x: at.x, y: at.y,
      width: CAR.bodyLength, height: CAR.bodyWidth,   // long side along +x
      angle: Math.atan2(road.ty, road.tx),
      friction: 0.1, frictionAir: 0, restitution: 0.25, density: 0.004
    });
    // The gas is the car's own once the lights go green (see #greenLight):
    // the driver steers, drifts and boosts. The circuit's pace scales how
    // fast that is.
    const base = { maxSpeed: CarControl.params.maxSpeed.initial, acceleration: CarControl.params.acceleration.initial, ...(this.activeCar?.control ?? {}) };
    this.car = new RaceCar(body, null, game, {
      image: this.art[this.activeCar?.sprite ?? 'carBlue'] ?? Object.values(this.art)[0],
      track: track!, marks: marksFor(scene),
      control: { ...base, handbrakeDrag: 0.35, maxSpeed: base.maxSpeed * this.pace, acceleration: base.acceleration * this.pace },
      roadGrip: this.roadGrip,
      surfaceAt: this.#surfaceAt(),
      // The boost shows itself: a flash the scene's post binding reads,
      // the streaks and the exhaust. No caption.
      onBoost: () => { this.flash = 1; }
    });
    this.#add(this.car);
  }

  /** What the circuit lays over its asphalt, asked per tick: the ice stretches, if it has any. */
  #surfaceAt(): SurfaceAt | null {
    const ice = [...this.game.entities].filter((entity): entity is IceStretch => entity.name === 'IceStretch');
    if (!ice.length) return null;
    return (x, y) => (ice.some((stretch) => stretch.covers(x, y)) ? 'ice' : null);
  }

  /** The director draws one thing: the personal-best ghost. */
  override draw(): void {
    if (this.dead || !this.visible) return;
    this.ghost.draw();
  }

  #add(entity: Entity): Entity {
    this.game.entities.add(entity);
    this.game.physics.add(entity.body);
    this.roundEntities.push(entity);
    return entity;
  }

  /**
   * The round's props: the objects of the scene's `props` layer, built
   * again from the file, plus every slick the session has spilled.
   *
   * Materialising the scene's own objects is what keeps the editor and
   * the race honest with each other — move a cone in the editor and the
   * next round starts with it moved.
   */
  #buildProps(spills: Spill[]): void {
    const scene = this.game.sceneManager.getCurrentScene()!;
    for (const object of this.#propObjects()) {
      const entity = scene.materializeObject(object);
      if (!entity) continue;
      this.roundEntities.push(entity);
      if (entity.name === 'Checkpoint') {
        (entity as Checkpoint).onCross = (entity as Checkpoint).finish ? () => this.#crossFinish() : (index) => this.#crossCheckpoint(index);
      } else if (entity.name === 'Barrel') {
        (entity as Barrel).onSpill = (spill) => this.#spill(spill);
      }
    }
    for (const spill of spills) this.#slick(spill);
  }

  /** A slick on the road: an oil prefab of the scene's, where the spill is. */
  #slick(spill: Spill): Entity | null | undefined {
    const scene = this.game.sceneManager.getCurrentScene();
    const entity = scene?.spawnPrefab('oil', {
      x: spill.x, y: spill.y, angle: spill.angle ?? 0,
      width: spill.radius * 1.6, height: spill.radius * 1.6,
      properties: { radius: spill.radius }
    });
    if (entity) this.roundEntities.push(entity);
    return entity;
  }

  /**
   * A barrel has toppled. A live round dirties the track for the rest of
   * the session; a replay's spills belong to the round being replayed.
   */
  #spill(spill: Spill): void {
    if (this.mode === 'live') this.spills.push(spill);
    // Not into `roundSpills`: that is what the round *started* from, and
    // it is what a saved best records. Adding this round's own spills to
    // it put oil on the road for a replay that was not there for the lap.
    this.#slick(spill);
  }

  // === Lap logic ===

  #crossCheckpoint(index: number): void {
    if (this.lapStartStep === null || index !== this.nextCheckpoint) return;
    this.nextCheckpoint++;
    this.game.soundManager.playSound('checkpoint');
    const ticks = this.lapTicks!;
    this.lapSplits.push(ticks);
    const best = this.best?.splits?.[index];
    this.split = { index, ticks, delta: best === undefined ? null : ticks - best, step: this.game.time.steps };
  }

  #crossFinish(): void {
    const steps = this.game.time.steps;
    if (this.lapStartStep === null) {
      this.lapStartStep = steps;
      this.lapFrames = [];
      this.lapSplits = [];
      this.nextCheckpoint = 0;
      return;
    }
    if (this.nextCheckpoint < this.checkpoints) return; // shortcut or spin

    const ticks = steps - this.lapStartStep;
    this.lastLapTicks = ticks;
    this.split = { index: null, ticks, delta: this.best ? ticks - this.best.lapTicks : null, step: steps };
    this.game.soundManager.playSound('lap');

    const isBest = this.mode === 'live' && (!this.best || ticks < this.best.lapTicks);
    if (isBest) {
      this.best = {
        signature: this.signature!,
        lapTicks: ticks,
        lapStart: this.recorder!.inputs.length - ticks,
        lapEnd: this.recorder!.inputs.length,
        inputs: this.recorder!.inputs.slice(),
        checks: this.recorder!.checks.slice(),
        splits: this.lapSplits.slice(),
        spills: this.roundSpills!.map((spill) => ({ ...spill })),
        car: this.activeCar.id,
        // The ghost is the whole round from the green light, so it sets off
        // alongside the player next time rather than waiting for the line.
        ghost: this.roundFrames.slice()
      };
      saveBest(this.circuit, this.best);
      this.announce('NEW BEST LAP · ENTER REPLAYS IT');
    }

    // The next lap is already running (flying start).
    this.lapStartStep = steps;
    this.nextCheckpoint = 0;
    this.lapSplits = [];
    this.lapFrames = [];
  }

  // === Per-tick and per-frame work ===

  /**
   * The first tick sets the circuit up — by then the scene's objects
   * stand and its road path resolves — and every tick after it runs the
   * round.
   */
  override fixedUpdate(dt: number): void {
    super.fixedUpdate(dt);
    if (!this.track) this.#begin();
    if (!this.car || this.car.dead) return;

    if (this.mode === 'live' && this.recorder) {
      this.recorder.tick();
      const pos = this.car.body.position;
      this.roundFrames.push(pos.x, pos.y, this.car.body.angle);
    }
    if (this.mode === 'replay' && this.playback) {
      this.playback.tick();
      if (this.playback.done) {
        this.mode = 'done';
        this.lastVerdict = this.playback.verdict;
        this.tag = this.playback.verdict;
        this.playback.stop();
        this.playback = null;
        this.timers.push(this.game.time.after(3, () => this.newRound()));
      }
    }
    this.ghost.tick();
    // The boost flash fades; the scene's post binding reads it.
    this.flash = Math.max(0, this.flash - dt * 3);

    // Wrong-way: velocity against the track's direction for a while.
    const velocity = this.car.body.velocity;
    const speed = Math.hypot(velocity.x, velocity.y);
    if (speed > 80 && this.mode === 'live') {
      const sample = this.track!.samples[this.track!.nearest(this.car.body.position.x, this.car.body.position.y)]!;
      const along = velocity.x * sample.tx + velocity.y * sample.ty;
      this.wrongWayFor = along < 0 ? this.wrongWayFor + this.game.time.fixedTimestep : 0;
    } else {
      this.wrongWayFor = 0;
    }
  }

  /**
   * Replay the best round — or, before a lap has ever been scored, the
   * round driven so far: an instant replay of whatever just happened,
   * cones and all.
   */
  startReplay(): void {
    if (this.mode === 'replay') {
      this.newRound();
      return;
    }
    if (this.best) {
      this.newRound(this.best);
      return;
    }
    if (this.recorder && this.recorder.inputs.length > 60) {
      this.newRound({
        inputs: this.recorder.inputs.slice(),
        checks: this.recorder.checks.slice(),
        spills: this.roundSpills!
      });
      return;
    }
    this.announce('nothing to replay yet');
  }

  /**
   * Set the circuit up: the track off the scene's road path, the best lap
   * from storage, the camera on a point ahead of the car, the director
   * keys, and the first round.
   */
  #begin(): void {
    const game = this.game as M2D & { camera: Camera };
    const scene = game.sceneManager.getCurrentScene()!;
    this.track = trackFor(scene, this.roadPath);
    this.signature = raceSignature(scene.config);
    this.best = loadBest(this.circuit, this.signature);

    // Follow a point ahead of the car, so the road coming at you is on
    // screen rather than behind the bumper.
    const director = this;
    game.camera.follow({
      body: {
        get renderPosition() {
          const car = director.car;
          if (!car) return { x: 0, y: 0 };
          const pos = car.renderPosition;
          const velocity = car.body.velocity;
          const speed = Math.hypot(velocity.x, velocity.y) || 1;
          const reach = Math.min(240, speed * 0.42);
          return { x: pos.x + (velocity.x / speed) * reach, y: pos.y + (velocity.y / speed) * reach };
        }
      }
    });

    this.stopListening = game.input.on('keydown', (event) => {
      const does = (action: string) => game.actions.codes(action).includes(event.code!);
      if (does('restart')) this.newRound();
      else if (does('replay')) this.startReplay();
      else if (does('menu')) game.sceneManager.switchTo('mainMenu');
      else return;
      event.consume();
    });

    this.newRound();
    const start = this.car!.body.position;
    game.camera.x = start.x;
    game.camera.y = start.y;
  }

  override destroy(): void {
    super.destroy();
    this.stopListening?.();
    this.playback?.stop();
    this.game.input.setSnapshotSource(null);
  }
}
