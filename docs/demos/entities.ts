import { M2D, Entity, Constraint, type ActorBody, type ActorSprite } from 'm2d-engine';
import { initPhysics } from 'm2d-engine/physics';
import { Health, DamageFlash, Interactive } from 'm2d-engine/constraints';

/** A constraint: rocks the entity's drawn angle without touching the body. */
class Wobble extends Constraint {
  amount: number;
  time: number;

  constructor(entity: Entity, options: { amount?: number } = {}) {
    super(entity);
    this.amount = options.amount ?? 0.08;
    this.time = Math.random() * 10;
  }

  override update(deltaTime: number): void {
    this.time += deltaTime;
    this.entity.renderAngleOffset = Math.sin(this.time * 3) * this.amount;
  }
}

/** An actor built from constraints: health, a hit flash, hover and click handling. */
class Crate extends Entity {
  override name = 'Crate';

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D) {
    super(body, sprite, game);
    this.addConstraint('wobble', new Wobble(this));
    const flash = new DamageFlash(this, { duration: 0.12 });
    this.addConstraint('flash', flash);
    this.addConstraint('health', new Health(this, {
      maxHealth: 100,
      invulnerableDuration: 0.15,
      onDamage: () => flash.flash(),
      onDeath: () => this.remove()
    }));
    this.addConstraint('click', new Interactive(this, {
      cursor: 'pointer',
      onClick(this: Crate) { this.getConstraint('health')!.takeDamage(34); }
    }));
  }

  remove(): void {
    this.game.removeEntity(this);   // destroyed with it: the Interactive registration goes
  }

  override draw(deltaTime: number): void {
    const { x, y } = this.renderPosition;
    const renderer = this.game.renderer;
    renderer.pushTransform({ x, y, rotation: this.renderAngle });
    const hovered = (this.getConstraint('click') as Interactive).isHovered;
    renderer.drawRect({ x: -this.size.x / 2, y: -this.size.y / 2, width: this.size.x, height: this.size.y, fillStyle: hovered ? '#d7ccc8' : '#a1887f', cornerRadius: 3 });
    renderer.drawRect({ x: -this.size.x / 2 + 4, y: -this.size.y / 2 + 4, width: this.size.x - 8, height: this.size.y - 8, strokeStyle: '#6d4c41', lineWidth: 2 });
    renderer.popTransform();
    // An overridden draw must draw the constraints itself: the health bar and the flash.
    for (const constraint of this.constraints.values()) constraint.draw(deltaTime);
  }
}

class Floor extends Entity {
  override name = 'Floor';

  override draw(): void {
    const { x, y } = this.renderPosition;
    this.game.renderer.drawRect({ x: x - this.size.x / 2, y: y - this.size.y / 2, width: this.size.x, height: this.size.y, fillStyle: '#78909c' });
  }
}

const CRATES: [number, number][] = [[120, 318], [200, 318], [160, 270], [460, 318], [540, 318], [500, 270], [500, 222]];

const scene = {
  version: 7, type: 'level', name: 'main',
  world: { width: 640, height: 360, gravity: { x: 0, y: 1000 }, camera: { bounds: 'world' } },
  prefabs: {
    floor: { actor: 'Floor', physics: { bodyType: 'static' } },
    crate: { actor: 'Crate', physics: { bodyType: 'dynamic', friction: 0.8 } }
  },
  // Code that builds objects numbers its own ids; the loader never invents
  // one, because an invented id would not survive a reorder.
  layers: [{ name: 'main', objects: [
    { id: 'floor', prefab: 'floor', x: 320, y: 350, width: 640, height: 20 },
    ...CRATES.map(([x, y], i) => ({ id: `crate-${i + 1}`, prefab: 'crate', x, y, width: 44, height: 44 }))
  ] }]
};

export default async function start(canvas: HTMLCanvasElement): Promise<M2D> {
  await initPhysics();
  const game = new M2D(canvas, { width: 640, height: 360, initialScene: 'main', performanceStats: false });
  game.registerActor('Floor', Floor);
  game.registerActor('Crate', Crate);

  let emptyFor = 0;
  game.sceneManager.addScene('main', {
    fetch: async () => scene,
    // When every crate is gone, spawn the scene's crate prefab again, so
    // the body comes from the scene file. Spawning is simulation, so it
    // runs per tick.
    onFixedUpdate(dt) {
      const current = game.sceneManager.getCurrentScene()!;
      const left = [...game.entities].some((entity) => entity.prefab === 'crate');
      emptyFor = left ? 0 : emptyFor + dt;
      if (emptyFor < 1) return;
      emptyFor = 0;
      for (const [x, y] of CRATES) current.spawnPrefab('crate', { x, y: y - 200, width: 44 });
    }
  });

  await game.start();
  return game;
}
