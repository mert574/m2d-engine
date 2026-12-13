import { s } from 'm2d-engine/schema';
import { Entity, type ActorOptions, type M2D, type ActorBody, type ActorSprite } from 'm2d-engine';
import { Ghost, ObliquePlayer, type ObliquePlayerOptions } from 'm2d-kit/actors';
import { Footsteps, Attack } from 'm2d-engine/constraints';
import { drawGroundShadow, shadowForLift } from 'm2d-engine/renderers';
import { AttackSwing, HitBurst } from 'm2d-kit/effects';
import { Behavior } from 'm2d-kit/ai';

/**
 * Ash Row's cast. Everything stands on the ground plane: x along the
 * street, y the depth, drawn through the scene's `belt` projection so the
 * depth lane is compressed and a jump (`elevation`) rises freely. Ground
 * shadows come from the engine and shrink with the lift.
 */

/** A street lamp on the back kerb, unlit under the midday sun. */
export class Lamp extends Entity {
  override name = 'Lamp';

  /** The post stands 200px above its base, which is where its body is. */
  override get drawBounds() {
    const a = this.renderAnchor;
    return { x: a.x - 40, y: a.y - 200, width: 120, height: 220 };
  }

  override draw(): void {
    if (this.dead || !this.visible) return;
    const renderer = this.game.renderer;
    const a = this.renderAnchor;
    const top = a.y - 190;
    // The sun's shadow falls down-right of the post.
    drawGroundShadow(renderer, a.x + 26, a.y + 2, 40, { fade: 0.5, ratio: 0.22 });
    renderer.drawLine({ x1: a.x, y1: a.y, x2: a.x, y2: top + 14, strokeStyle: '#2e3238', lineWidth: 6 });
    renderer.drawLine({ x1: a.x + 2, y1: a.y, x2: a.x + 2, y2: top + 16, strokeStyle: 'rgba(255, 250, 235, 0.35)', lineWidth: 2 });
    renderer.drawLine({ x1: a.x, y1: top + 14, x2: a.x + 22, y2: top, strokeStyle: '#2e3238', lineWidth: 4 });
    renderer.drawRect({ x: a.x + 14, y: top - 6, width: 18, height: 22, fillStyle: '#3a3e46', cornerRadius: 3 });
    renderer.drawRect({ x: a.x + 17, y: top - 2, width: 12, height: 14, fillStyle: 'rgba(214, 228, 238, 0.85)', cornerRadius: 2 });
  }
}

/**
 * A thug. A `Ghost` (chase, contact damage, health) from a Flare sheet,
 * popped into the air when hit and faded out when it dies.
 */
export class Thug extends Ghost {
  static override properties = {
    sealed: s.boolean({ initial: false, description: 'Out of play until a rule unseals it: unseen, untouchable and still — a wave waiting for its section' }),
    windup: s.number({ initial: 0.45, positive: true, unit: 's', description: 'Raised arms before a strike lands: the tell' }),
    reach: s.number({ initial: 90, positive: true, unit: 'px', description: 'How close the rogue must be for a windup to start' }),
    hitLift: s.number({ initial: 260, min: 0, unit: 'px/s', label: 'Hit lift', description: 'How high a hit pops it' })
  };

  override sealed: boolean;
  windupTime: number;
  reach: number;
  hitLift: number;
  /** The collision mask to restore on unsealing (a sealed thug collides with nothing); public, so a snapshot keeps it. */
  sealedMask: number | null;
  /** Upward speed while popped into the air, px/s. */
  lift: number;
  override heading: number;
  /** Presentation: seconds the raised-arms pose holds after a blow. */
  strikeHold: number;
  /** Presentation: seconds of the flash along a landed blow. */
  declare strikeFlash?: number;
  declare moving?: boolean;
  onDeath: ((thug: Thug) => void) | null;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Thug> = {}) {
    super(body, sprite, game);
    this.sealed = options.sealed === true;
    this.windupTime = options.windup ?? 0.45;
    this.reach = options.reach ?? 90;
    this.hitLift = options.hitLift ?? 260;
    this.sealedMask = null;
    if (this.sealed) {
      // The editor shows a wave where it waits; only play hides it.
      this.visible = game.editMode === true;
      this.sealedMask = this.body.collisionFilter.mask;
      this.body.setCollisionFilter({ mask: 0 });
    }
    this.spriteFit = true;
    this.spriteSize = { x: 190, y: 190 };
    this.renderOffset.y = -54;
    this.heading = Math.PI;
    this.lift = 0;
    const chase = this.getConstraint('chase')!;
    chase.speed = 95;
    chase.idleSpeed = 40;
    chase.detectionRange = 1600;
    chase.wanderRadius = 60;
    // Brushing past a thug does nothing; the hurt comes from a telegraphed
    // swing, or there is no reading the fight.
    this.constraints.delete('contactDamage');
    this.addConstraint('attack', new Attack(this, {
      damage: 14, range: 95, arc: Math.PI * 0.9, cooldown: 100, knockback: 3000,
      targets: ['player'],
      windup: this.windupTime * 60,
      onStart: () => {
        this.game.soundManager.playSound('attack');
        this.strikeFlash = 0.3;
        this.strikeHold = 0.45;
      }
    }));
    this.addConstraint('behavior', new Behavior(this, {
      sightRange: 1600, patience: 2.5, strikeRange: this.reach,
      recover: 0.6, speed: 95, idleSpeed: 40
    }));
    this.strikeHold = 0;
    this.addConstraint('hitBurst', new HitBurst(this, { color: '#ffd0a0', radius: 40 }));
    const health = this.getConstraint('health')!;
    const onDamage = health.onDamage;
    health.onDamage = (amount) => {
      onDamage?.(amount);
      this.lift = this.hitLift;
    };
    this.onDeath = null;
    const onDeath = health.onDeath;
    health.onDeath = () => { onDeath?.(); this.onDeath?.(this); };
  }

  override onUnseal(): void {
    this.visible = true;
    if (this.sealedMask !== null) this.body.setCollisionFilter({ mask: this.sealedMask });
    this.sealedMask = null;
  }

  override fixedUpdate(dt: number): void {
    if (this.sealed) {
      this.body.setVelocity({ x: 0, y: 0 });
      return;
    }
    // Popped into the air, the ladder freezes: no windup starts off the ground.
    this.getConstraint('behavior')!.suspended = this.elevation > 0;
    super.fixedUpdate(dt);
    if (this.dead) return;
    if (this.elevation > 0 || this.lift > 0) {
      this.lift -= 1400 * dt;
      this.elevation = Math.max(0, this.elevation + this.lift * dt);
      if (this.elevation === 0) this.lift = 0;
    }
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.strikeFlash = Math.max(0, (this.strikeFlash ?? 0) - deltaTime);
    this.strikeHold = Math.max(0, this.strikeHold - deltaTime);
    const v = this.velocity;
    const speed = Math.hypot(v.x, v.y);
    // Hysteresis on both the gait and the facing: flipping animation on
    // every wobble around a threshold is a flicker, not a walk.
    if (speed > 30) this.moving = true;
    else if (speed < 10) this.moving = false;
    if (speed > 25) {
      const angle = Math.atan2(v.y, v.x);
      let turn = angle - this.heading;
      while (turn > Math.PI) turn -= Math.PI * 2;
      while (turn < -Math.PI) turn += Math.PI * 2;
      if (Math.abs(turn) > 0.45) this.heading = angle;
    }
    const hurt = (this.getConstraint('damageFlash')?.timeLeft ?? 0) > 0;
    const airborne = this.elevation > 0;
    const strike = this.getConstraint('attack')!;
    if (strike.isWindingUp || this.strikeHold > 0) {
      // The raised-arms pose, held through the windup and the blow. The
      // windup is the attack's replicated state, so a client holds it too.
      this.setDirectionalAnimation('swing', this.heading);
    } else {
      this.setDirectionalAnimation(airborne ? 'die' : hurt ? 'hit' : this.moving ? 'run' : 'idle', this.heading);
    }
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    const renderer = this.game.renderer;
    const a = this.renderAnchor;
    drawGroundShadow(renderer, a.x, a.y, 46, { ...shadowForLift(this.renderElevation), ratio: 0.3 });
    // The tell: a ring tightening at the feet through the windup, and a
    // flash along the blow when it lands.
    const strike = this.getConstraint('attack')!;
    if (strike.isWindingUp && strike.windup > 0) {
      const k = Math.max(0, 1 - strike.windupTime / strike.windup);
      renderer.pushTransform({ x: a.x, y: a.y, scaleX: 1, scaleY: 0.4 });
      renderer.drawArc({ x: 0, y: 0, radius: 30 + 50 * k, strokeStyle: `rgba(255, 120, 80, ${0.9 - 0.5 * k})`, lineWidth: 3 });
      renderer.popTransform();
    }
    if ((this.strikeFlash ?? 0) > 0) {
      const k = this.strikeFlash! / 0.3;
      const pos = this.renderPosition;
      const hx = pos.x + Math.cos(this.heading) * 55;
      renderer.drawArc({ x: hx, y: pos.y + 10, radius: 34 * (1.3 - k), strokeStyle: `rgba(255, 200, 150, ${0.8 * k})`, lineWidth: 4 * k + 1 });
    }
    super.draw(deltaTime);
  }
}

/**
 * The rogue: the oblique player with a jump and the genre's moves.
 *
 *   X          A three-hit chain: jab, cross, and a finisher that launches
 *              whoever it lands on. Mash within the window to keep it going.
 *   X, airborne  A drop kick: one heavier hit on the way down.
 *   C          A sweep kick: shorter reach but all the way around, and it
 *              throws the crowd back. Its own cooldown.
 *
 * The chain and the launcher are the engine's `Attack` combo; the sweep is
 * a second `Attack` under its own name, with its own swing effect.
 */
export class Rogue extends ObliquePlayer {
  /** Seconds the kick's pose still holds. */
  kickHold: number;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ObliquePlayerOptions = {}) {
    // The rogue's defaults, under whatever the scene sets: a declared property typed in the inspector must win.
    super(body, sprite, game, { attackRange: 80, attackArc: Math.PI * 0.9, jumpSpeed: 520, gravity: 1700, ...options });
    this.heading = 0;
    const control = this.getConstraint('control')!;
    control.maxSpeed = 230;

    const attack = this.getConstraint('attack')!;
    attack.cooldown = 0.28;
    attack.combo = [
      { damage: 12, knockback: 2500 },
      { damage: 14, knockback: 3500 },
      { damage: 26, knockback: 9000 }
    ];
    attack.onHit = (other, step) => {
      // The finisher launches; the drop kick pops a little too.
      if (step === 2 && 'lift' in other) other.lift = 330;
      else if (this.isAirborne && 'lift' in other) other.lift = 200;
    };
    const baseCombo = attack.combo;
    control.onAttack = () => {
      // Airborne, the chain gives way to one heavy drop kick.
      attack.combo = this.isAirborne ? [{ damage: 30, knockback: 7000 }] : baseCombo;
      attack.startAttack(this.heading);
    };

    this.addConstraint('kick', new Attack(this, {
      damage: 10, range: 66, arc: Math.PI * 2, cooldown: 72, knockback: 8000,
      onStart: () => {
        this.game.soundManager.playSound('attack');
        this.setDirectionalAnimation('cast', this.heading, { restart: true });
        this.kickHold = 0.4;
      },
      onHit: (other) => { if ('lift' in other) other.lift = 160; }
    }));
    this.kickHold = 0;

    this.addConstraint('swing', new AttackSwing(this, { color: ['#ffe3b0', '#ffd27a', '#ff9a4a'], reach: 80 }));
    this.addConstraint('sweep', new AttackSwing(this, { color: '#bfeaff', reach: 66, attack: 'kick', duration: 0.4 }));
    this.addConstraint('hitBurst', new HitBurst(this, { color: '#ffb47a', radius: 34 }));
    this.addConstraint('footsteps', new Footsteps(this, { sounds: ['step1', 'step2', 'step3', 'step4'], stride: 36 }));
    this.onJump = () => this.game.soundManager.playSound('jump');
  }

  override fixedUpdate(dt: number): void {
    super.fixedUpdate(dt);
    if (this.dead) return;
    this.kickHold = Math.max(0, this.kickHold - dt);
    const input = this.input;
    if (input.justPressed('KeyC')) (this.getConstraint('kick') as Attack).startAttack(this.heading);
  }

  override update(deltaTime: number): void {
    if (this.kickHold > 0) {
      // Hold the kick's pose: tick the cycle, not the facing.
      Entity.prototype.update.call(this, deltaTime);
      return;
    }
    super.update(deltaTime);
  }

  override draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;
    const a = this.renderAnchor;
    drawGroundShadow(this.game.renderer, a.x, a.y, 50, { ...shadowForLift(this.renderElevation), ratio: 0.3 });
    super.draw(deltaTime);

  }
}
