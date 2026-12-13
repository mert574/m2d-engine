import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';
import type { M2D } from 'm2d-engine';

/** What a module in docs/demos/ exports. */
interface DemoModule {
  default(canvas: HTMLCanvasElement): Promise<M2D>;
}

const demos = import.meta.glob<DemoModule>(['../../demos/*.ts', '../../demos/*/main.ts']);

/**
 * Runs a demo from docs/demos/ on the component's canvas.
 *
 * The engine only runs in a browser, so the demo module is imported after
 * mount, never during server-side rendering. The instance is paused while
 * scrolled out of view and destroyed when the page is left.
 */
export function useDemo(props: { name: string }, canvas: Ref<HTMLCanvasElement | null>) {
  const status = ref<'loading' | 'running' | 'error'>('loading');
  const message = ref('');

  let game: M2D | null = null;
  let observer: IntersectionObserver | null = null;

  onMounted(async () => {
    const load = demos[`../../demos/${props.name}.ts`] ?? demos[`../../demos/${props.name}/main.ts`];
    if (!load) {
      status.value = 'error';
      message.value = `No demo named "${props.name}" in docs/demos/.`;
      return;
    }
    try {
      const module = await load();
      game = await module.default(canvas.value!);
      // Reachable from the browser console as document.querySelector('canvas').m2d
      Object.assign(canvas.value!, { m2d: game });
      status.value = 'running';
      observer = new IntersectionObserver(([entry]) => {
        if (game) game.paused = !entry!.isIntersecting;
      });
      observer.observe(canvas.value!);
    } catch (error) {
      status.value = 'error';
      message.value = (error as Error).message;
      console.error(error);
    }
  });

  onBeforeUnmount(() => {
    observer?.disconnect();
    observer = null;
    game?.destroy();
    game = null;
  });

  return { status, message };
}
