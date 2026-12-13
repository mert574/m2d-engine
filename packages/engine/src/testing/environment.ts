/**
 * Environment shim so renderer tests run both headless (Node + @napi-rs/canvas)
 * and in a real browser (vitest browser mode), without the tests themselves
 * knowing which one they are in.
 */

/** What this takes from `@napi-rs/canvas`: Skia behind the canvas element's own interface. */
interface NodeCanvas { createCanvas(width: number, height: number): HTMLCanvasElement }

/** Pixels read back from a canvas: raw RGBA, top-left origin. */
export interface CanvasPixels { width: number; height: number; data: Uint8ClampedArray }

const hasDOM = typeof globalThis.document !== 'undefined' &&
  typeof globalThis.document.createElement === 'function';

let createCanvasElement: (width: number, height: number) => HTMLCanvasElement;

if (hasDOM) {
  createCanvasElement = (width, height) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  };
} else {
  // @napi-rs/canvas is a native Node addon. The specifier is kept out of a literal
  // import() so Vite does not try to resolve/bundle it when this module is
  // served to the browser project (where this branch never runs).
  const nodeCanvasSpecifier = '@napi-rs/canvas';
  const mod: NodeCanvas & { default?: NodeCanvas } = await import(/* @vite-ignore */ nodeCanvasSpecifier);
  const createCanvas = mod.createCanvas ?? mod.default?.createCanvas;
  if (!createCanvas) {
    throw new Error('@napi-rs/canvas is required to run renderer tests headlessly');
  }

  createCanvasElement = (width, height) => {
    const canvas = createCanvas(width, height);
    // Renderers set canvas.style.cursor; the Node canvas has no style object.
    if (!canvas.style) Object.assign(canvas, { style: {} });
    return canvas;
  };

  // The sprite fixtures and the text labels draw on canvases from document.createElement.
  globalThis.document = {
    createElement(tag: string) {
      if (tag !== 'canvas') {
        throw new Error(`Unsupported element in headless tests: ${tag}`);
      }
      return createCanvasElement(300, 150);
    }
  } as unknown as Document;
}

/**
 * Install a `window` global for tests that construct an M2D headlessly.
 *
 * Rapier's WASM glue reads its clock through `window.performance` whenever
 * a `window` exists, and a stub without it makes the first physics step
 * panic ("RuntimeError: unreachable") and poisons the module for the rest
 * of the worker. So the stub always carries the real `performance`. A test
 * that needs to observe listener traffic passes overrides.
 */
export function installWindowStub<T extends object>(overrides: T = {} as T): Window & typeof globalThis & T {
  globalThis.window = {
    devicePixelRatio: 1,
    performance: globalThis.performance,
    addEventListener: () => {},
    removeEventListener: () => {},
    ...overrides
  } as unknown as Window & typeof globalThis;
  return globalThis.window as Window & typeof globalThis & T;
}

/** Read back a 2D canvas as raw RGBA, top-left origin. */
export function readCanvas2DPixels(target: HTMLCanvasElement): CanvasPixels {
  const ctx = target.getContext('2d')!;
  const image = ctx.getImageData(0, 0, target.width, target.height);
  return { width: image.width, height: image.height, data: image.data };
}

/**
 * Read back a WebGL2 canvas as raw RGBA, top-left origin.
 *
 * gl.readPixels returns rows bottom-up, so they are flipped here to match
 * readCanvas2DPixels and the conformance suite's coordinate convention.
 *
 * The renderer must have created its context with preserveDrawingBuffer: true
 * (or the read must happen in the same task as the draw) for the contents to
 * still be there.
 */
export function readWebGLPixels(target: HTMLCanvasElement): CanvasPixels {
  const gl = target.getContext('webgl2');
  if (!gl) {
    throw new Error(
      'readWebGLPixels: target has no WebGL2 context. Either the renderer did not ' +
      'create one, or this browser has WebGL2 disabled (see vitest.browser.config.ts flags).'
    );
  }

  const width = gl.drawingBufferWidth;
  const height = gl.drawingBufferHeight;
  const raw = new Uint8Array(width * height * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);

  const data = new Uint8ClampedArray(raw.length);
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    data.set(raw.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
  }
  return { width, height, data };
}

export { createCanvasElement, hasDOM };

/**
 * A canvas with the display-side geometry the engine reads: a client size
 * and a bounding rect, as a browser layout would give it.
 */
export function displayCanvas(cssWidth: number, cssHeight: number): HTMLCanvasElement {
  const canvas = createCanvasElement(cssWidth, cssHeight);
  setDisplaySize(canvas, cssWidth, cssHeight);
  return canvas;
}

/** Re-declare a canvas's displayed size, for resize tests. */
export function setDisplaySize(canvas: HTMLCanvasElement, width: number, height: number): void {
  Object.defineProperty(canvas, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(canvas, 'clientHeight', { value: height, configurable: true });
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height, right: width, bottom: height }) as DOMRect;
}

/** The document listener stubs the window stub does not cover; for a beforeAll. */
export function stubDocumentListeners(): void {
  globalThis.document.addEventListener ??= () => {};
  globalThis.document.removeEventListener ??= () => {};
}
