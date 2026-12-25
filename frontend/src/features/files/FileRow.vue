<script setup lang="ts">
import { useId } from 'vue'
import FileGlyph from './FileGlyph.vue'
import FileToolIcon from './FileToolIcon.vue'

defineProps<{
  name: string
  directory?: boolean
  caption: string
  modified?: string
  action?: string
  forward?: boolean
}>()
defineEmits<{ open: [] }>()
const captionId = useId()
</script>

<template>
  <tr class="file-entry">
    <td class="file-main">
      <slot name="choice" />
      <component :is="action ? 'button' : 'div'" :type="action ? 'button' : undefined" class="file-info"
        :aria-label="action" :aria-describedby="action ? captionId : undefined" :title="name" @click="action && $emit('open')">
        <FileGlyph :name="name" :directory="directory" />
        <span class="file-copy">
          <bdi class="file-name">{{ name }}</bdi>
          <small :id="captionId">{{ caption }}<span v-if="modified" class="file-time"> · {{ modified }}</span></small>
        </span>
        <FileToolIcon v-if="forward" class="file-forward" name="chevron" />
      </component>
    </td>
    <td class="file-row-actions"><slot /></td>
  </tr>
</template>
