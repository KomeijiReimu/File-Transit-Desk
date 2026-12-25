<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import AppIcon from '@/components/AppIcon.vue'

defineProps<{ title: string; pending: boolean }>()
defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const titleId = useId()
const previous = document.activeElement

onMounted(() => {
  dialog.value?.showModal()
  dialog.value?.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
})
onBeforeUnmount(() => {
  dialog.value?.close()
  if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
})
</script>

<template>
  <dialog ref="dialog" class="hd-dialog" :aria-labelledby="titleId" @cancel.prevent="!pending && $emit('close')">
    <header class="hd-row">
      <h2 :id="titleId">{{ title }}</h2>
      <button type="button" class="hd-icon-button" aria-label="关闭" :disabled="pending" @click="$emit('close')"><AppIcon name="close" /></button>
    </header>
    <slot />
  </dialog>
</template>
