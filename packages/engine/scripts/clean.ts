// The first step of `npm run build`: no file of an earlier build is left in `dist/`.
import { rmSync } from 'node:fs';

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });
