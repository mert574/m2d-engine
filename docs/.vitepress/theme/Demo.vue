<script setup lang="ts">
import { ref } from 'vue';
import { useDemo } from './useDemo.ts';

// Declared as values: Vue's compiler reads an imported props type through TypeScript's JS API, which TypeScript 7 has none of.
const props = defineProps({
  /** `docs/demos/<name>.ts`, or `docs/demos/<name>/main.ts` for a multi-file demo. */
  name: { type: String, required: true },
  /** CSS aspect ratio of the canvas. */
  aspect: { type: String, default: '16 / 9' }
});
const canvas = ref<HTMLCanvasElement | null>(null);
const { status, message } = useDemo(props, canvas);
</script>

<template>
  <figure class="m2d-demo" :data-status="status">
    <canvas ref="canvas" :style="{ aspectRatio: aspect }"></canvas>
    <p v-if="status === 'loading'" class="m2d-demo-status">Loading demo…</p>
    <p v-else-if="status === 'error'" class="m2d-demo-status m2d-demo-error">{{ message }}</p>
    <figcaption v-if="$slots.default"><slot /></figcaption>
  </figure>
</template>
