<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import FileGlyph from './FileGlyph.vue'
import { observeThumbnail, type ThumbnailTarget } from './thumbnail'

const props = defineProps<{ target: ThumbnailTarget; name: string }>()
const box = ref<HTMLElement>()
const src = ref<string>()
let release: (() => void) | undefined

onMounted(() => {
  if (box.value) release = observeThumbnail(box.value, props.target, value => { src.value = value })
})
onBeforeUnmount(() => release?.())
</script>

<template>
  <span ref="box" class="file-thumbnail-box" aria-hidden="true">
    <img v-if="src" class="file-thumbnail" :src="src" alt="" draggable="false" decoding="async" @error="src = undefined" />
    <FileGlyph v-else :name="name" />
  </span>
</template>
