import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { CARS, CAR_CHOICE, carById, chosenCar } from '../src/circuit/cars.ts';
import { carOfLine } from '../src/circuit/menuParts.ts';
import type { M2D } from 'm2d-engine';
import type { ProjectDeclaration, UIDocument, UIElementConfig } from 'm2d-engine/schema';

/**
 * Night Circuit's garage: each line records the project's `car` choice and
 * returns to the grid, and the race reads the car off the player's state.
 */

const GARAGE = JSON.parse(readFileSync(new URL('../src/circuit/scenes/garage.json', import.meta.url), 'utf8')) as UIDocument;
const PROJECT = JSON.parse(readFileSync(new URL('../src/circuit/m2d.project.json', import.meta.url), 'utf8')) as ProjectDeclaration;

/** A line of the garage's menu. */
type Line = Extract<UIElementConfig, { type: 'menuItem' }>;

describe('the garage', () => {
  it('offers every car once, as the project declares them, and each line goes back to the grid', () => {
    const lines = (GARAGE.elements as Line[]).filter((element) => element.properties?.set?.choice === CAR_CHOICE);
    expect(lines.map((line) => line.properties!.set!.value)).toEqual(CARS.map((car) => car.id));
    expect(PROJECT.choices![CAR_CHOICE]!.values).toEqual(CARS.map((car) => car.id));
    expect(carById(PROJECT.choices![CAR_CHOICE]!.initial)!.name).toBe('Tourer');
    for (const line of lines) expect(line.properties!.onClick).toBe('mainMenu');
  });

  it('reads a car from a line\'s set, and nothing else', () => {
    for (const car of CARS) expect(carOfLine({ properties: { set: { choice: 'car', value: car.id } } } as Line)).toBe(car);
    expect(carOfLine({ properties: { set: { choice: 'difficulty', value: 'sprint' } } } as Line)).toBeNull();
    expect(carOfLine({ properties: { onClick: 'mainMenu' } } as Line)).toBeNull();
    expect(carOfLine(undefined)).toBeNull();
  });

  it('races the car the player\'s state names, the project\'s initial until they choose', () => {
    const game = (car: string | undefined) => ({ players: { local: { state: car === undefined ? {} : { car } } }, choices: { initial: () => PROJECT.choices![CAR_CHOICE]!.initial } }) as unknown as M2D;
    expect(chosenCar(game(undefined)).name).toBe('Tourer');
    expect(chosenCar(game('drift')).name).toBe('Slider');
    expect(chosenCar(game('tank')).name).toBe('Tourer');
  });
});
