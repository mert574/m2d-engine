import {
  Entity, Projectile, type ActorBody, type ActorOptions, type ActorSprite, type Camera, type Constraint, type M2D, type ProjectileOptions
} from 'm2d-engine';
import type { PhysicsBody2D, PhysicsWorld2D } from 'm2d-engine/physics';
import { s } from 'm2d-engine/schema';
import { Trigger } from 'm2d-engine/actors';
import { Health, Chase, Hover } from 'm2d-engine/constraints';
import { HitBurst } from 'm2d-kit/effects';
import { ThrustControl } from 'm2d-kit/controls';

/**
 * Salvage Run's cast. Every sprite is Kenney's Space Shooter Redux art,
 * which points up the page, while a body's angle of zero points along +x;
 * `SPRITE_UP` is the quarter turn between the two. The camera turns with
 * the ship, so everything here draws in world space and lets the view
 * rotate around it.
 */
const SPRITE_UP = Math.PI / 2;
const HULL = 100;

type LaserOptions = ProjectileOptions & { tint?: string };

/** Something that answers a laser hit itself, beside the damage it takes. */
type LaserTarget = Entity & { onLaserHit?(laser: Laser): void };

interface Shot {
  sprite?: ActorSprite;
  tint: string;
  targetNames: string[];
  damage: number;
  speed?: number;
  /** How far ahead of the owner it starts, in px. */
  offset?: number;
}

/** Where a sprite from the scene's sheets can be found at runtime. */
const sheet = (game: M2D, name: string): ActorSprite => game.sceneManager.getCurrentScene()?.spriteSheets.get(name) ?? null;

/** A laser bolt. Owned by whoever fired it and blind to them. */
export class Laser extends Projectile {
  override name = 'Laser';
  tint: string;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: LaserOptions = {}) {
    super(body, sprite, game, { speed: 900, damage: 12, maxLifetime: 1.6, destroyOnWallHit: true, ...options });
    this.tint = options.tint ?? '#7fd4ff';
  }

  override onHitTarget(entity: Entity): void {
    super.onHitTarget(entity);
    (entity as LaserTarget).onLaserHit?.(this);
  }

  override draw(): void {
    if (this.dead) return;
    const pos = this.renderPosition;
    const renderer = this.game.renderer;
    if (this.sprite) this.sprite.draw('default', pos.x, pos.y, { width: 9, height: 54, rotation: this.rotation + SPRITE_UP });
    renderer.drawArc({
      x: pos.x, y: pos.y, radius: 22,
      fillStyle: { type: 'radial', x: pos.x, y: pos.y, r0: 0, r1: 22, stops: [{ offset: 0, color: `${this.tint}66` }, { offset: 1, color: `${this.tint}00` }] },
      blend: 'additive'
    });
    renderer.drawLight({ x: pos.x, y: pos.y, radius: 90, color: this.tint, intensity: 0.5, z: 10 });
  }
}

/** Spawn a laser from `owner` along `angle`, with its own sprite and targets. */
export function fireLaser(owner: Entity, angle: number, { sprite = null, tint, targetNames, damage, speed = 900, offset = 40 }: Shot): Laser {
  const game = owner.game;
  const x = owner.position.x + Math.cos(angle) * offset;
  const y = owner.position.y + Math.sin(angle) * offset;
  const body = (game.physics as PhysicsWorld2D).createBox({ x, y, width: 8, height: 30, angle: angle + SPRITE_UP, friction: 0, frictionAir: 0, restitution: 0, isSensor: true });
  const laser = new Laser(body, sprite, game, {
    direction: { x: Math.cos(angle), y: Math.sin(angle) }, owner, targetNames, tint, damage, speed,
    // On its own layer and blind to it, so lasers cross lasers.
    layer: 'shot', collidesWith: ['field', 'ship', 'raider']
  });
  laser.spriteFit = true;
  game.entities.add(laser);
  game.physics.add(body);
  return laser;
}

/**
 * The ship. Thrust and turn through `ThrustControl`; the camera keeps the
 * nose up. Lasers on X, a boost on C. The hull shows its damage: Kenney's
 * damage overlays appear as health falls.
 */
export class Ship extends Entity {
  /** The thruster flare lights the field well past the hull. */
  override get drawBounds() {
    return this.boundsAround(360);
  }

  override name = 'Player';

  static override properties = {
    fireInterval: s.number({ initial: 0.17, positive: true, unit: 's', label: 'Fire interval' }),
    laserDamage: s.number({ initial: 12, min: 0, label: 'Laser damage' }),
    laserSpeed: s.number({ initial: 900, positive: true, unit: 'px/s', label: 'Laser speed' }),
    gunSpread: s.number({ initial: 14, min: 0, unit: 'px', label: 'Gun spread', description: 'How far each gun sits from the nose' }),
    ramFree: s.number({ initial: 120, min: 0, unit: 'px/s', label: 'Free ram speed', description: 'A meteor met slower than this costs nothing' }),
    ramDamage: s.number({ initial: 0.12, min: 0, label: 'Ram damage', description: 'Hull lost per px/s above the free speed' }),
    ramMax: s.number({ initial: 40, min: 0, label: 'Ram cap' }),
    laser: s.ref('spritesheet', { description: 'The bolt it fires' }),
    flame: s.ref('spritesheet', { description: 'The engine flame' }),
    flameBoost: s.ref('spritesheet', { description: 'The flame while boosting' }),
    shield: s.ref('spritesheet', { description: 'The shield that flashes on a hit' }),
    damage1: s.ref('spritesheet', { label: 'Damage 1', description: 'The hull at two thirds' }),
    damage2: s.ref('spritesheet', { label: 'Damage 2', description: 'The hull at a third' }),
    damage3: s.ref('spritesheet', { label: 'Damage 3', description: 'The hull nearly gone' })
  };

  declare body: PhysicsBody2D;
  override heading: number;
  fireWait: number;
  /** Presentation: seconds the shield still flashes after a hit. */
  shieldFlash: number;
  fireInterval: number;
  laserDamage: number;
  laserSpeed: number;
  gunSpread: number;
  ramFree: number;
  ramDamage: number;
  ramMax: number;
  laserSheet: ActorSprite;
  damageSheets: ActorSprite[];
  flame: ActorSprite;
  flameBoost: ActorSprite;
  shieldSprite: ActorSprite;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Ship> = {}) {
    super(body, sprite, game);
    body.setMass(1.2);
    this.spriteFit = true;
    this.spriteSize = { x: 84, y: 56 };
    this.renderAngleOffset = SPRITE_UP;
    this.heading = (body as PhysicsBody2D).angle;
    this.fireWait = 0;
    this.shieldFlash = 0;
    this.fireInterval = options.fireInterval ?? 0.17;
    this.laserDamage = options.laserDamage ?? 12;
    this.laserSpeed = options.laserSpeed ?? 900;
    this.gunSpread = options.gunSpread ?? 14;
    this.ramFree = options.ramFree ?? 120;
    this.ramDamage = options.ramDamage ?? 0.12;
    this.ramMax = options.ramMax ?? 40;
    // The art the scene names (null headless, where nothing draws).
    this.laserSheet = options.laser ?? null;
    this.damageSheets = [options.damage1, options.damage2, options.damage3].map((each) => each ?? null);
    this.flame = options.flame ?? null;
    this.flameBoost = options.flameBoost ?? null;
    this.shieldSprite = options.shield ?? null;

    this.addConstraint('health', new Health(this, {
      maxHealth: HULL, invulnerableDuration: 0.6,
      onDamage: () => { this.shieldFlash = 0.35; this.game.soundManager.playSound('hit'); },
      onDeath: () => { this.game.soundManager.playSound('lose'); this.game.gameOver(); }
    }));
    this.addConstraint('hitBurst', new HitBurst(this, { color: '#9fe0ff', radius: 50 }));
    // The HUD carries the hull; a bar beside a sprite turns into a stick
    // under a rotating camera.
    this.getConstraint('health')!.draw = () => {};
    this.addConstraint('control', new ThrustControl(this, {
      thrust: 560, reverse: 300, maxSpeed: 440, turn: 2.3, drag: 0.4,
      boostThrust: 2.4, boostSpeed: 1.7, boostDuration: 1.1, boostCooldown: 5,
      onFire: () => this.fire(),
      onBoost: () => this.game.soundManager.playSound('boost')
    }));
  }

  fire(): void {
    if (this.fireWait > 0) return;
    this.fireWait = this.fireInterval;
    const angle = this.body.angle;
    // Two guns, one each side of the nose.
    for (const side of [-1, 1]) {
      const px = Math.cos(angle + SPRITE_UP) * this.gunSpread * side;
      const py = Math.sin(angle + SPRITE_UP) * this.gunSpread * side;
      const laser = fireLaser(this, angle, { sprite: this.laserSheet, tint: '#7fd4ff', targetNames: ['Meteor', 'Drone'], damage: this.laserDamage, speed: this.laserSpeed });
      laser.body.setPosition({ x: laser.position.x + px, y: laser.position.y + py });
    }
    this.game.soundManager.playSound('laser');
  }

  override fixedUpdate(dt: number): void {
    super.fixedUpdate(dt);
    if (this.dead) return;
    this.fireWait = Math.max(0, this.fireWait - dt);
    this.heading = this.body.angle;
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.shieldFlash = Math.max(0, this.shieldFlash - deltaTime);
  }

  override onCollisionStart(other: ActorBody): void {
    super.onCollisionStart(other);
    // Ramming a meteor costs hull in proportion to how hard.
    if (other.entity?.name === 'Meteor') {
      const v = this.velocity;
      const u = other.velocity;
      const closing = Math.hypot(v.x - u.x, v.y - u.y);
      const damage = Math.round(Math.min(this.ramMax, Math.max(0, closing - this.ramFree) * this.ramDamage));
      if (damage > 0) this.getConstraint('health')!.takeDamage(damage);
    }
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    const renderer = this.game.renderer;
    const pos = this.renderPosition;
    const angle = this.renderAngle;
    const control = this.getConstraint('control') as Constraint as ThrustControl;
    const throttle = control.throttle;

    // Engine flame behind the nose, longer with the throttle, stronger on a boost.
    if (throttle > 0.05) {
      const sprite = control.boosting ? this.flameBoost : this.flame;
      const length = 36 + throttle * 30 + (control.boosting ? 24 : 0);
      const back = angle - this.renderAngleOffset + Math.PI;
      const fx = pos.x + Math.cos(back) * (28 + length / 2);
      const fy = pos.y + Math.sin(back) * (28 + length / 2);
      sprite?.draw('default', fx, fy, { width: 18, height: length, rotation: angle + Math.PI, globalAlpha: 0.9 });
      renderer.drawArc({
        x: fx, y: fy, radius: 40 + throttle * 16,
        fillStyle: { type: 'radial', x: fx, y: fy, r0: 0, r1: 40 + throttle * 16, stops: [{ offset: 0, color: control.boosting ? 'rgba(255, 170, 90, 0.45)' : 'rgba(120, 190, 255, 0.4)' }, { offset: 1, color: 'rgba(120, 190, 255, 0)' }] },
        blend: 'additive'
      });
      renderer.drawLight({ x: fx, y: fy, radius: 220 + throttle * 80, color: control.boosting ? '#ffb070' : '#7fb8ff', intensity: 0.8, z: 20 });
    }

    super.draw(deltaTime);
    // Damage overlays, Kenney's, as the hull falls.
    const health = this.getConstraint('health')!;
    const k = 1 - health.currentHealth / health.maxHealth;
    const stage = k > 0.7 ? 2 : k > 0.4 ? 1 : k > 0.15 ? 0 : -1;
    if (stage >= 0) this.damageSheets[stage]?.draw('default', pos.x, pos.y, { width: this.spriteSize!.x, height: this.spriteSize!.y, rotation: angle });
    if (this.shieldFlash > 0) {
      const a = this.shieldFlash / 0.35;
      this.shieldSprite?.draw('default', pos.x, pos.y, { width: 110, height: 90, rotation: angle, globalAlpha: 0.8 * a });
    }
    // Cockpit running light.
    renderer.drawLight({ x: pos.x, y: pos.y, radius: 160, color: '#bfe3ff', intensity: 0.35, z: 30 });
  }
}

type SizeClass = 'big' | 'med' | 'small';

/** A size class: its health, and the class and sheets of the two it splits into. */
interface MeteorSize { next: SizeClass | null; health: number; sheets?: string[]; size?: number }

/**
 * A meteor: a tumbling rock that splits in two when shot down to nothing,
 * big to medium to small, and that costs the ship hull when it is rammed.
 */
export class Meteor extends Entity {
  override name = 'Meteor';

  static override properties = {
    sizeClass: s.enumOf(['big', 'med', 'small'], { label: 'Size class', description: 'What it shatters into; from its width when unset' }),
    spin: s.number({ initial: 0.3, unit: 'rad/s' }),
    drift: s.tuple([s.number(), s.number()], { unit: 'px/s', description: 'Its starting velocity, x and y' })
  };

  sizeClass: SizeClass;
  /** Presentation: seconds the flash of a hit still shows. */
  flash: number;
  onShatter: ((meteor: Meteor) => void) | null;

  static SIZES: Record<SizeClass, MeteorSize> = { big: { next: 'med', health: 60, sheets: ['brownMed1', 'greyMed2'], size: 70 }, med: { next: 'small', health: 30, sheets: ['brownSmall1', 'greySmall2'], size: 43 }, small: { next: null, health: 14 } };

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Meteor> = {}) {
    super(body, sprite, game);
    this.spriteFit = true;
    this.sizeClass = options.sizeClass ?? (this.size.x > 120 ? 'big' : this.size.x > 60 ? 'med' : 'small');
    const spec = Meteor.SIZES[this.sizeClass];
    body.setAngularVelocity(options.spin ?? 0.3);
    if (options.drift) body.setVelocity({ x: options.drift[0], y: options.drift[1] });
    this.addConstraint('health', new Health(this, {
      maxHealth: spec.health, invulnerableDuration: 0.05,
      onDamage: () => { this.flash = 0.12; },
      onDeath: () => this.shatter()
    }));
    this.getConstraint('health')!.draw = () => {};
    this.flash = 0;
    this.onShatter = null;
  }

  shatter(): void {
    const game = this.game;
    const spec = Meteor.SIZES[this.sizeClass];
    game.soundManager.playSound('zap');
    this.onShatter?.(this);
    if (spec.next) {
      const rng = game.rng;
      for (let i = 0; i < 2; i++) {
        const name = spec.sheets![i % spec.sheets!.length]!;
        const a = rng.next() * Math.PI * 2;
        const d = Meteor.SIZES[spec.next].size!;
        const chunk = game.createEntity({
          type: 'Meteor',
          x: this.position.x + Math.cos(a) * d * 0.6,
          y: this.position.y + Math.sin(a) * d * 0.6,
          width: d, height: d,
          spritesheet: sheet(game, name),
          options: { sizeClass: spec.next, spin: (rng.next() - 0.5) * 2.4, drift: [this.velocity.x + Math.cos(a) * 90, this.velocity.y + Math.sin(a) * 90] },
          physics: { bodyType: 'dynamic', shape: 'circle', friction: 0.2, frictionAir: 0, restitution: 0.7 }
        }) as Meteor;
        chunk.onShatter = this.onShatter;
        // A shard is the same kind of rock: the minimap plots it as its parent's prefab.
        chunk.prefab = this.prefab;
        game.entities.add(chunk);
        game.physics.add(chunk.body);
      }
    }
    game.removeEntity(this);
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.flash = Math.max(0, this.flash - deltaTime);
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    super.draw(deltaTime);
    if (this.flash > 0) {
      const pos = this.renderPosition;
      this.game.renderer.drawArc({ x: pos.x, y: pos.y, radius: this.size.x * 0.55, fillStyle: `rgba(255, 240, 220, ${0.5 * this.flash / 0.12})`, blend: 'additive' });
    }
  }
}

/** A drone: hunts the ship, turns to face it, fires red bolts in range. */
export class Drone extends Entity {
  /** Its running light reaches past the hull. */
  override get drawBounds() {
    return this.boundsAround(140);
  }

  override name = 'Drone';

  static override properties = {
    fireRange: s.number({ initial: 700, positive: true, unit: 'px', label: 'Fire range' }),
    fireInterval: s.number({ initial: 1.4, positive: true, unit: 's', label: 'Fire interval', description: 'Plus up to 0.6 s at random, so a pack does not fire in unison' }),
    laserDamage: s.number({ initial: 9, min: 0, label: 'Laser damage' }),
    laserSpeed: s.number({ initial: 620, positive: true, unit: 'px/s', label: 'Laser speed' }),
    laser: s.ref('spritesheet', { description: 'The bolt it fires' })
  };

  declare body: PhysicsBody2D;
  facing: number;
  fireRange: number;
  fireInterval: number;
  laserDamage: number;
  laserSpeed: number;
  laserSheet: ActorSprite;
  fireWait: number;
  /** Presentation: seconds the flash of a hit still shows. */
  hurt: number;
  onDestroyed: ((drone: Drone) => void) | null;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Drone> = {}) {
    super(body, sprite, game);
    this.spriteFit = true;
    this.renderAngleOffset = SPRITE_UP;
    this.facing = -Math.PI / 2;
    this.fireRange = options.fireRange ?? 700;
    this.fireInterval = options.fireInterval ?? 1.4;
    this.laserDamage = options.laserDamage ?? 9;
    this.laserSpeed = options.laserSpeed ?? 620;
    this.laserSheet = options.laser ?? null;
    this.fireWait = 1 + game.rng.next();
    this.hurt = 0;
    this.addConstraint('chase', new Chase(this, { speed: 170, idleSpeed: 60, detectionRange: 1100, wanderRadius: 220, wanderInterval: 2.5 }));
    this.addConstraint('health', new Health(this, {
      maxHealth: 40, invulnerableDuration: 0.05,
      onDamage: () => { this.hurt = 0.15; },
      onDeath: () => { this.game.soundManager.playSound('zap'); this.onDestroyed?.(this); this.game.removeEntity(this); }
    }));
    this.addConstraint('hitBurst', new HitBurst(this, { color: '#ff9a7a', radius: 44 }));
    this.getConstraint('health')!.draw = () => {};
    this.onDestroyed = null;
  }

  override fixedUpdate(dt: number): void {
    super.fixedUpdate(dt);
    if (this.dead) return;
    const player = this.game.players.nearestAvatar(this.position);
    if (!player) return;
    const dx = player.position.x - this.position.x;
    const dy = player.position.y - this.position.y;
    const dist = Math.hypot(dx, dy);
    this.facing = Math.atan2(dy, dx);
    this.body.setAngle(this.facing);
    this.fireWait -= dt;
    if (dist < this.fireRange && this.fireWait <= 0) {
      this.fireWait = this.fireInterval + this.game.rng.next() * 0.6;
      fireLaser(this, this.facing, { sprite: this.laserSheet, tint: '#ff8a6a', targetNames: ['Player'], damage: this.laserDamage, speed: this.laserSpeed, offset: 50 });
      this.game.soundManager.playSound('droneLaser');
    }
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.hurt = Math.max(0, this.hurt - deltaTime);
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    const pos = this.renderPosition;
    const renderer = this.game.renderer;
    renderer.drawArc({
      x: pos.x, y: pos.y, radius: 46,
      fillStyle: { type: 'radial', x: pos.x, y: pos.y, r0: 10, r1: 46, stops: [{ offset: 0, color: 'rgba(255, 90, 70, 0.25)' }, { offset: 1, color: 'rgba(255, 90, 70, 0)' }] },
      blend: 'additive'
    });
    super.draw(deltaTime);
    if (this.hurt > 0) renderer.drawArc({ x: pos.x, y: pos.y, radius: this.size.x * 0.6, fillStyle: `rgba(255, 220, 200, ${0.6 * this.hurt / 0.15})`, blend: 'additive' });
    renderer.drawLight({ x: pos.x, y: pos.y, radius: 140, color: '#ff6a5a', intensity: 0.45, z: 20 });
  }
}

/** A salvage pod: spins, glows, and counts toward the gate. */
export class Salvage extends Entity {
  /** Its glow reaches past the crate. */
  override get drawBounds() {
    return this.boundsAround(160);
  }

  override name = 'Salvage';
  onTaken: ((pod: Salvage) => void) | null;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D) {
    super(body, sprite, game);
    this.spriteFit = true;
    this.spriteSize = { x: 26, y: 40 };
    const hover = new Hover(this, { amplitude: 0, spin: 1.4 });
    hover.angle = game.rng.next() * Math.PI * 2;
    this.addConstraint('spin', hover);
    this.onTaken = null;
  }

  override onCollisionStart(other: ActorBody): void {
    super.onCollisionStart(other);
    if (this.game.players.isAvatar(other.entity) && this.game.entities.has(this)) {
      this.game.soundManager.playSound('salvage');
      this.game.removeEntity(this);
      this.onTaken?.(this);
    }
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    const pos = this.renderPosition;
    const pulse = 0.8 + 0.2 * Math.sin(this.game.time.elapsed * 3 + pos.x);
    this.game.renderer.drawArc({
      x: pos.x, y: pos.y, radius: 48 * pulse,
      fillStyle: { type: 'radial', x: pos.x, y: pos.y, r0: 0, r1: 48 * pulse, stops: [{ offset: 0, color: 'rgba(255, 214, 110, 0.45)' }, { offset: 1, color: 'rgba(255, 214, 110, 0)' }] },
      blend: 'additive'
    });
    super.draw(deltaTime);
    this.game.renderer.drawLight({ x: pos.x, y: pos.y, radius: 160 * pulse, color: '#ffd66e', intensity: 0.6, z: 20 });
  }
}

/** The jump gate: a ring of light that opens when every pod is aboard. */
export class Gate extends Trigger {
  /** Its light reaches three radii out. */
  override get drawBounds() {
    return this.boundsAround(Math.max(this.size.x, this.size.y) * 1.5);
  }

  static override properties = {
    ...Trigger.properties,
    sealed: s.boolean({ initial: true, description: 'Closed until a rule unseals it' })
  };

  override sealed: boolean;
  time: number;
  beacon: ActorSprite;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Gate> = {}) {
    super(body, sprite, game, options);
    this.sealed = options.sealed ?? true;
    this.time = 0;
    this.beacon = sprite;
  }

  override draw(deltaTime: number): void {
    if (!this.visible) return;
    this.time += deltaTime;
    const renderer = this.game.renderer;
    const pos = this.body.renderPosition;
    const r = this.size.x / 2;
    const colour = this.sealed ? '150, 110, 255' : '120, 220, 255';
    const breathe = 0.9 + 0.1 * Math.sin(this.time * 1.5);
    renderer.drawArc({
      x: pos.x, y: pos.y, radius: r * 1.4 * breathe,
      fillStyle: { type: 'radial', x: pos.x, y: pos.y, r0: r * 0.5, r1: r * 1.4 * breathe, stops: [{ offset: 0, color: `rgba(${colour}, 0.3)` }, { offset: 1, color: `rgba(${colour}, 0)` }] },
      blend: 'additive'
    });
    renderer.drawArc({ x: pos.x, y: pos.y, radius: r, strokeStyle: `rgba(${colour}, 0.9)`, lineWidth: 5 });
    renderer.drawArc({ x: pos.x, y: pos.y, radius: r * 0.78, strokeStyle: `rgba(${colour}, 0.45)`, lineWidth: 2 });
    // Four beacons orbiting the rim, Kenney's star pickups.
    for (let i = 0; i < 4; i++) {
      const a = this.time * (this.sealed ? 0.4 : 1.2) + (i / 4) * Math.PI * 2;
      this.beacon?.draw('default', pos.x + Math.cos(a) * r, pos.y + Math.sin(a) * r, { width: 34, height: 33, rotation: a });
    }
    renderer.drawLight({ x: pos.x, y: pos.y, radius: r * 3, color: this.sealed ? '#9a70ff' : '#78dcff', intensity: 0.7 * breathe, z: 10 });
  }
}

interface Nebula { x: number; y: number; r: number; colour: string }
type StarSheet = 'star1' | 'star2' | 'star3';
interface Star { x: number; y: number; size: number; sheet: StarSheet; phase: number; rate: number }

/**
 * The sky between the far star tile and the field: nebula glows at a
 * third of the camera's travel and a scatter of Kenney's star sprites at
 * half of it, twinkling. An entity at zIndex -2 rather than a scene hook,
 * because the background hook runs under the tile layers.
 */
export class Sky extends Entity {
  /** It paints the view, not its body: never culled (core/viewCull.ts). */
  override get drawBounds(): null {
    return null;
  }

  override name = 'Sky';

  static override properties = {
    seed: s.number({ initial: 5, description: 'Fixes where the stars fall' }),
    stars: s.integer({ initial: 900, min: 0 })
  };

  nebulae: Nebula[];
  stars: Star[];
  sheets: Record<StarSheet, ActorSprite> | null;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Sky> = {}) {
    super(body, sprite, game);
    body.setCollisionFilter({ category: 0, mask: 0 });
    this.zIndex = -2;
    this.depth = -Infinity;
    const seed = options.seed ?? 5;
    let s = seed * 7919 + 13;
    const rand = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
    const w = game.options.worldWidth;
    const h = game.options.worldHeight;
    this.nebulae = [
      { x: 900, y: 1400, r: 1100, colour: '80, 110, 230' }, { x: 3200, y: 4600, r: 1400, colour: '160, 90, 210' },
      { x: 5400, y: 1200, r: 1200, colour: '70, 170, 210' }, { x: 2200, y: 2600, r: 800, colour: '210, 120, 170' },
      { x: 5800, y: 5400, r: 1300, colour: '90, 130, 220' }
    ];
    this.stars = Array.from({ length: options.stars ?? 900 }, () => ({
      x: rand() * w * 1.4 - w * 0.2, y: rand() * h * 1.4 - h * 0.2,
      size: 6 + rand() * 12, sheet: (['star1', 'star2', 'star3'] as const)[Math.floor(rand() * 3)]!, phase: rand() * 6.28, rate: 0.6 + rand() * 1.6
    }));
    this.sheets = null;
  }

  override draw(): void {
    const game = this.game;
    this.sheets ??= { star1: sheet(game, 'star1'), star2: sheet(game, 'star2'), star3: sheet(game, 'star3') };
    const renderer = game.renderer;
    const camera = game.camera as Camera;
    const area = camera.getVisibleArea();
    const t = game.time.elapsed;
    for (const n of this.nebulae) {
      const x = n.x + camera.x * 0.7;
      const y = n.y + camera.y * 0.7;
      if (x + n.r < area.left || x - n.r > area.right || y + n.r < area.top || y - n.r > area.bottom) continue;
      renderer.drawArc({ x, y, radius: n.r, fillStyle: { type: 'radial', x, y, r0: 0, r1: n.r, stops: [{ offset: 0, color: `rgba(${n.colour}, 0.34)` }, { offset: 0.55, color: `rgba(${n.colour}, 0.12)` }, { offset: 1, color: `rgba(${n.colour}, 0)` }] }, blend: 'additive' });
    }
    const sx = camera.x * 0.5;
    const sy = camera.y * 0.5;
    for (const star of this.stars) {
      const x = star.x + sx;
      const y = star.y + sy;
      if (x < area.left - 20 || x > area.right + 20 || y < area.top - 20 || y > area.bottom + 20) continue;
      const twinkle = 0.55 + 0.45 * Math.sin(t * star.rate + star.phase);
      this.sheets[star.sheet]?.draw('default', x, y, { width: star.size, height: star.size, globalAlpha: twinkle });
    }
  }
}
