import { describe, it, expect } from 'vitest';
import { assetBase, fileUrl, moduleUrl, projectGameOptions, type HostProject } from '../src/host.ts';

/** What the project file contributes to a game the editor plays or edits. */
const project = (fields: Partial<HostProject> = {}): HostProject => ({
  name: 'Night Circuit', root: '/p', definition: 'game.js', hooks: null, basePath: '.', initialScene: 'mainMenu',
  display: {}, actions: {}, choices: {}, layers: [], scenes: [], ...fields
});

describe('a project file\'s URL', () => {
  it('reaches a POSIX root and a Windows one alike', () => {
    expect(fileUrl(project({ root: '/home/me/game' }), 'a.png')).toBe('/@fs/home/me/game/a.png');
    expect(fileUrl(project({ root: 'C:/Users/me/game' }), 'a.png')).toBe('/@fs/C:/Users/me/game/a.png');
    expect(moduleUrl(project({ root: 'C:/game' }), 'game.js', 2)).toBe('/@fs/C:/game/game.js?t=2');
    expect(assetBase(project({ root: 'C:/game' }))).toBe('/@fs/C:/game/');
    expect(assetBase(project({ root: 'C:/game', basePath: './assets/' }))).toBe('/@fs/C:/game/assets/');
  });
});

describe('a project\'s game options', () => {
  it('declares its actions and choices only when it has some, and saves under its own name', () => {
    expect(projectGameOptions(project())).toEqual({ saveId: 'Night Circuit' });
    const declared = projectGameOptions(project({
      actions: { menu: ['Escape'] },
      choices: { car: { values: ['tourer', 'sprint'], initial: 'tourer' } },
      layers: ['ship', 'rock'],
      display: { clearColor: '#000', width: 1280 }
    }), { textureFilter: 'nearest' });
    expect(declared).toEqual({
      textureFilter: 'nearest', clearColor: '#000',
      actions: { menu: ['Escape'] }, choices: { car: { values: ['tourer', 'sprint'], initial: 'tourer' } }, layers: ['ship', 'rock'],
      saveId: 'Night Circuit'
    });
  });
});
