export interface BenchScene {
  /** The example's folder under `examples/src`. */
  example: string;
  /** The scene's name in that example. */
  scene: string;
}

export const SCENES: Readonly<Record<string, BenchScene>> = {
  showcase: { example: 'showcase', scene: 'showcase' },
  facility: { example: 'topdown', scene: 'level1' },
  circuit: { example: 'circuit', scene: 'circuit1' },
  yard: { example: 'yard', scene: 'yard' },
  lot: { example: 'yard', scene: 'lot' }
};
