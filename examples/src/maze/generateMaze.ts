/** A grid square, by column and row. */
export type Cell = [x: number, y: number];

/**
 * Carve a maze with an iterative backtracker over a fixed-seed PRNG, so the
 * layout is deterministic: every visitor (and every bug report) sees the same
 * maze. Returns a boolean grid, true = wall. Cells and walls both occupy one
 * grid square, which is why the dimensions must be odd.
 *
 * Not the level's: the courts are scene files, carved once by
 * `scripts/courtyards.ts` with this, and the files are the courts. What
 * still draws from it live is the main menu's survey of a garden (the
 * `gardenPlan` backdrop layer), so the menu and the courts are
 * recognisably the same kind of place.
 */
export function generateMaze(cols: number, rows: number, seed: number): boolean[][] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };

  const wall = Array.from({ length: rows }, () => Array<boolean>(cols).fill(true));
  wall[1]![1] = false;
  const stack: Cell[] = [[1, 1]];
  while (stack.length) {
    const [x, y] = stack[stack.length - 1]!;
    const open = ([[2, 0], [-2, 0], [0, 2], [0, -2]] as const).filter(([dx, dy]) => {
      const nx = x + dx, ny = y + dy;
      return nx > 0 && ny > 0 && nx < cols - 1 && ny < rows - 1 && wall[ny]![nx];
    });
    if (!open.length) {
      stack.pop();
      continue;
    }
    const [dx, dy] = open[Math.floor(rand() * open.length)]!;
    wall[y + dy / 2]![x + dx / 2] = false;
    wall[y + dy]![x + dx] = false;
    stack.push([x + dx, y + dy]);
  }
  return wall;
}

/**
 * Shortest route between two passage cells, as a list of `[x, y]` grid
 * cells. Breadth-first over four-connected passages; a perfect maze has
 * exactly one route, so this is also the only one.
 */
export function solveMaze(wall: boolean[][], from: Cell, to: Cell): Cell[] {
  const rows = wall.length, cols = wall[0]!.length;
  const key = (x: number, y: number) => y * cols + x;
  const previous = new Map<number, Cell | null>([[key(...from), null]]);
  const queue: Cell[] = [from];

  for (let head = 0; head < queue.length; head++) {
    const [x, y] = queue[head]!;
    if (x === to[0] && y === to[1]) break;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows || wall[ny]![nx]) continue;
      if (previous.has(key(nx, ny))) continue;
      previous.set(key(nx, ny), [x, y]);
      queue.push([nx, ny]);
    }
  }

  const path: Cell[] = [];
  for (let cell: Cell | null | undefined = to; cell; cell = previous.get(key(...cell))) path.push(cell);
  return path.reverse();
}
