import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { describeGpuTimingConformance } from '../conformance/gpuTiming.ts';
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

describeGpuTimingConformance('WebGLRenderer without the timer extension', {
  clocks: ['webgl2'],
  make() {
    const canvas = createCanvasElement(48, 36);
    const gl = canvas.getContext('webgl2')!;
    const getExtension = gl.getExtension.bind(gl) as (name: string) => unknown;
    gl.getExtension = ((name: string) => name.includes('timer_query') ? null : getExtension(name)) as typeof gl.getExtension;
    const renderer = new WebGLRenderer();
    renderer.init(canvas, { width: 48, height: 36 });
    return renderer;
  },
  draw(renderer) {
    renderer.beginFrame();
    renderer.drawRect({ x: 2, y: 2, width: 8, height: 8, fillStyle: '#f00' });
    renderer.endFrame();
  }
});
