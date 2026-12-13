import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { describeRendererConformance } from '../conformance/rendererConformance.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';

/** Runs the backend contract against the WebGL2 renderer. */
describeRendererConformance({
  name: 'WebGLRenderer',
  createRenderer: () => new WebGLRenderer({
    // Keep the drawing buffer around so readPixels sees the presented frame.
    contextAttributes: { preserveDrawingBuffer: true }
  }),
  createTarget: (width, height) => createCanvasElement(width, height),
  readPixels: readWebGLPixels
});
