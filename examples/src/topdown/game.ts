import type { M2D } from 'm2d-engine';
import { registerEffects } from 'm2d-kit/effects';
import {
  FacilityWall, SpecterGhost, SentryTurret, DataCore, ExtractionPad, ScannerAgent
} from './facilityActors.ts';
import { FloorMarks, CeilingLamp } from './facilityFloor.ts';
import { Sonar } from './sonar.ts';
import { MotionTracker } from './menuBackdrop.ts';

/**
 * The facility's definition: the cast and the options its simulation
 * depends on, and nothing that shows them. See m2d.project.json.
 */

/** Register the cast, on a displayed game or the editor's. */
export function register(game: M2D): void {
  game.registerBackdropLayer('motionTracker', () => new MotionTracker());
  for (const [name, actor] of Object.entries({
    TopDownPlayer: ScannerAgent, Ghost: SpecterGhost, Platform: FacilityWall,
    Coin: DataCore, ExtractionPad, Turret: SentryTurret, FloorMarks, CeilingLamp
  })) game.registerActor(name, actor);
  // The shared effects the cast attaches in code, registered so a scene may retune them by slot.
  registerEffects(game);
  game.registerConstraint('Sonar', Sonar);
}
