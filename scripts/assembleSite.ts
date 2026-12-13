// The last step of `npm run build`: the docs build becomes `site/`, with the
// demos' build merged into `site/examples/`, beside the docs' own index page.
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

rmSync(at('site'), { recursive: true, force: true });
cpSync(at('docs/dist'), at('site'), { recursive: true });
cpSync(at('examples/dist'), at('site/examples'), { recursive: true });
