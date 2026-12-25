<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from '@/components/AppIcon.vue'

defineProps<{ title: string; busy?: boolean }>()
defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()

// 原生模态层隔离工作台和传输条，关闭后焦点回到原来的文件。
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="file-sheet ft-glass" aria-labelledby="file-sheet-title" @cancel.prevent="!busy && $emit('close')">
    <header>
      <h2 id="file-sheet-title">{{ title }}</h2>
      <button class="file-tool" type="button" :disabled="busy" aria-label="关闭" @click="$emit('close')"><AppIcon name="close" /></button>
    </header>
    <div class="file-sheet-content"><slot /></div>
  </dialog>
</template>
