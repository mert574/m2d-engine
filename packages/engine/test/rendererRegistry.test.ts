import { describe, it, expect } from 'vitest';

import {
  createRenderer,
  registerRenderer,
  BaseRenderer,
  WebGLRenderer,
  WebGPURenderer,
  UIRenderer
} from '../src/core/renderers/index.ts';
import type { RecordedMethod } from '../src/testing/recordingRenderer.ts';

describe('renderer registry', () => {
  it('resolves the built-in backends by name', () => {
    expect(createRenderer('webgl')).toBeInstanceOf(WebGLRenderer);
    expect(createRenderer('webgpu')).toBeInstanceOf(WebGPURenderer);
  });

  it('defaults to the WebGL2 backend', () => {
    expect(createRenderer()).toBeInstanceOf(WebGLRenderer);
  });

  it('accepts a renderer class', () => {
    class CustomRenderer extends WebGLRenderer {}
    expect(createRenderer(CustomRenderer)).toBeInstanceOf(CustomRenderer);
  });

  it('passes an existing instance straight through', () => {
    const instance = new WebGLRenderer();
    expect(createRenderer(instance)).toBe(instance);
  });

  it('registers and resolves a new backend', () => {
    class WebGLStub extends BaseRenderer {}
    registerRenderer('webgl-stub', WebGLStub);

    expect(createRenderer('webgl-stub')).toBeInstanceOf(WebGLStub);
  });

  it('throws a helpful error for an unknown backend', () => {
    expect(() => createRenderer('nope')).toThrowError(/Unknown renderer: 'nope'/);
    expect(() => createRenderer('nope')).toThrowError(/webgl, webgpu/);
  });

  it('exports the pieces a backend author needs', () => {
    expect(BaseRenderer).toBeTypeOf('function');
    expect(UIRenderer).toBeTypeOf('function');
  });
});

describe('BaseRenderer contract', () => {
  it('cannot be instantiated directly', () => {
    expect(() => new BaseRenderer()).toThrowError(/abstract/);
  });

  it('allows subclasses to be instantiated', () => {
    class Subclass extends BaseRenderer {}
    expect(() => new Subclass()).not.toThrow();
  });

  it('throws a clear error for each unimplemented method', () => {
    class Bare extends BaseRenderer {}
    const bare = new Bare();

    const required: [method: RecordedMethod, args: unknown[]][] = [
      ['init', [{}, {}]],
      ['destroy', []],
      ['resize', [1, 1]],
      ['clear', ['#000']],
      ['endGpuFrame', []],
      ['endFrame', []],
      ['beginScreenFrame', []],
      ['endScreenFrame', []],
      ['applyCamera', [{}]],
      ['drawSprite', [{}]],
      ['drawImage', [{}]],
      ['drawRect', [{}]],
      ['drawLine', [{}]],
      ['drawArc', [{}]],
      ['drawPath', [{}]],
      ['drawText', [{}]],
      ['drawParticles', [{}]],
      ['setAmbientLight', ['#fff']],
      ['drawLight', [{}]],
      ['drawShadowCaster', [{}]],
      ['setPostEffects', [null]],
      ['pushTransform', [{}]],
      ['popTransform', []],
      ['pushClip', [{}]],
      ['popClip', []],
      ['measureText', ['x', {}]],
      ['setCursor', ['default']]
    ];

    for (const [method, args] of required) {
      expect(() => (bare as unknown as Record<RecordedMethod, (...args: unknown[]) => void>)[method](...args), `${method} should report as unimplemented`)
        .toThrowError(/not implemented/i);
    }
  });

  it('provides working shared behaviour without a backend', () => {
    class Bare extends BaseRenderer {}
    const bare = new Bare();

    // hitTest, debug flags, stats and FPS are backend-agnostic.
    expect(bare.hitTest(5, 5, { type: 'rect', x: 0, y: 0, width: 10, height: 10 })).toBe(true);
    expect(bare.isDebugEnabled()).toBe(false);
    expect(bare.getDebugLayer()).toBe('default');
    expect(bare.getStats().drawCalls).toBe(0);
    expect(() => bare.beginFrame()).not.toThrow();
  });

  it('keeps private debug state isolated per instance', () => {
    class Bare extends BaseRenderer {}
    const a = new Bare();
    const b = new Bare();

    a.setDebugEnabled(true);
    a.setDebugLayer('physics');

    expect(b.isDebugEnabled()).toBe(false);
    expect(b.getDebugLayer()).toBe('default');
  });
});
