import { execFileSync, spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

export interface Checkout {
  folder: string;
  commit: string;
}

/** The files of a commit with their own dependencies, kept for the next comparison. */
export async function checkOut(repo: string, revision: string, parent: string): Promise<Checkout> {
  const commit = execFileSync('git', ['rev-parse', '--short', '--verify', '--end-of-options', `${revision}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
  const folder = join(parent, commit);
  if (existsSync(folder)) return { folder, commit };

  // Under another name until it is whole, so an interrupted one is never mistaken for a checkout.
  const unfinished = `${folder}.unfinished`;
  await rm(unfinished, { recursive: true, force: true });
  await mkdir(unfinished, { recursive: true });
  const archive = `${unfinished}.tar`;
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, commit], { cwd: repo });
  // GNU tar reads `C:` in a path as a remote host, so it is given none.
  execFileSync('tar', ['-xf', relative(unfinished, archive)], { cwd: unfinished });
  await rm(archive);
  await writeFile(join(unfinished, '.gitignore'), '*\n');
  installDependencies(unfinished);
  await rename(unfinished, folder);
  return { folder, commit };
}

function installDependencies(folder: string): void {
  // `npm` is a script on Windows, which only a shell starts. Nothing here comes from outside.
  const { status, stderr } = spawnSync('npm ci --ignore-scripts --no-audit --no-fund --prefer-offline', { cwd: folder, shell: true, encoding: 'utf8' });
  if (status !== 0) throw new Error(`npm ci failed in ${folder}:\n${stderr.trim().split('\n').slice(-5).join('\n')}`);
}

/** Copies the examples' files that git ignores (built models, generated sprites) to where a checkout lacks them. */
export async function copyBuiltAssets(repo: string, checkout: string): Promise<number> {
  const ignored = execFileSync('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', 'examples/src'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 });
  const absent = ignored.split('\0').filter((path) => path && !existsSync(join(checkout, path)));
  for (const path of absent) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await copyFile(join(repo, path), join(checkout, path), constants.COPYFILE_FICLONE);
  }
  return absent.length;
}
