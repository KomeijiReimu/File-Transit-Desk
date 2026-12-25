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
  selectable?: boolean
  selecting?: boolean
  checked?: boolean
}>()
defineEmits<{ open: []; press: [event: PointerEvent] }>()
const captionId = useId()
</script>

<template>
  <tr class="file-entry">
    <td class="file-main">
      <slot name="choice" />
      <component :is="action ? 'button' : 'div'" :type="action ? 'button' : undefined" class="file-info"
        :class="{ 'can-select': selectable }" :title="name"
        :aria-label="selectable && selecting ? name : action" :aria-pressed="selectable && selecting ? checked : undefined"
        :aria-describedby="action ? captionId : undefined" @pointerdown="selectable && $emit('press', $event)"
        @click="action && $emit('open')">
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
