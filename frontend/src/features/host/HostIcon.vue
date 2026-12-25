<script setup lang="ts">
const paths = {
  quick: 'M14 2 3 14h7l-1 8 12-13h-8z',
  server: 'M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm0 11h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM7 6.5h.5M7 17.5h.5',
  scan: 'M3 7V5a2 2 0 0 1 2-2h2m10 0h2a2 2 0 0 1 2 2v2m0 10v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2m4-5h10',
  wifi: 'M2 8.2a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0m-11 3.7a6.4 6.4 0 0 1 8 0M12 19.5h.01',
  add: 'M5 12h14M12 5v14',
  edit: 'm15 5 4 4M3 21l5-1.5L21 6.4a1.8 1.8 0 0 0 0-2.5l-1-1a1.8 1.8 0 0 0-2.5 0L4.4 16Z',
  copy: 'M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2Zm-6 7a2 2 0 0 1-1-2V5q0-2 2-2h8q1.5 0 2 1.5',
  external: 'M14 4h6v6m-9 3 9-9M9 4H6q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-3',
  play: 'M6 5a1.25 1.25 0 0 1 1.9-1.1l12 7a1.25 1.25 0 0 1 0 2.2l-12 7A1.25 1.25 0 0 1 6 19Z',
  stop: 'M6 4h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V6q0-2 2-2Z',
  check: 'm5 12 4 4L19 6',
  power: 'M12 2v9m5.5-6.5a9 9 0 1 1-11 0',
  lock: 'M6.5 10h11q2 0 2 2v7q0 2-2 2h-11q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 5v1.5',
}

withDefaults(defineProps<{ name: keyof typeof paths; size?: number }>(), { size: 18 })
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <path :d="paths[name]" :fill="name === 'play' || name === 'stop' ? 'currentColor' : 'none'" />
  </svg>
</template>
