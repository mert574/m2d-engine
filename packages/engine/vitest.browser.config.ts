import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

// test/browser/** and test/gpu/* in headless Chromium, on demand. Setup, and the
// M2D_BROWSER and M2D_BROWSER_FLAGS variables: docs/contributing/testing.md.
const flags = process.env.M2D_BROWSER_FLAGS?.split(' ').filter(Boolean);

// Even headless, SwiftShader connects to the X server in DISPLAY, and a refusal
// leaves the page with no WebGL2.
const env = { ...process.env };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;

export default defineConfig({
  // Pre-bundle the WASM physics module; discovering it mid-run makes Vite
  // reload the page under the tests.
  optimizeDeps: {
    include: ['@dimforge/rapier2d-compat', '@dimforge/rapier3d-compat']
  },
  test: {
    name: 'browser',
    include: ['test/browser/**/*.test.{js,ts}', 'test/gpu/*.test.{js,ts}'],
    setupFiles: ['./src/testing/setup.ts'],
    // Every page draws through Chromium's one GPU process, so files running
    // side by side finish no sooner and time out waiting for each other.
    fileParallelism: false,
    // The gpu project's limit, for the same files on a software GPU.
    testTimeout: 30000,
    browser: {
      enabled: true,
      provider: playwright({
        launchOptions: {
          executablePath: process.env.M2D_BROWSER || undefined,
          env,
          args: flags ?? [
            '--enable-unsafe-swiftshader',
            // Without the Vulkan flags, WebGPU is torn down on first use.
            '--enable-unsafe-webgpu',
            '--enable-features=Vulkan',
            '--use-vulkan=swiftshader',
            '--use-gl=angle',
            '--use-angle=swiftshader',
            '--ignore-gpu-blocklist'
          ]
        }
      }),
      headless: true,
      screenshotFailures: false,
      instances: [
        {
          browser: 'chromium'
        }
      ]
    }
  }
});
