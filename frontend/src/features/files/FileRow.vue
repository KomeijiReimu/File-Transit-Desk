<script setup lang="ts">
import { computed, useId } from 'vue'
import FileGlyph from './FileGlyph.vue'
import FileThumbnail from './FileThumbnail.vue'
import FileToolIcon from './FileToolIcon.vue'
import type { ThumbnailTarget } from './thumbnail'

const props = defineProps<{
  name: string
  directory?: boolean
  caption: string
  modified?: string
  action?: string
  forward?: boolean
  selectable?: boolean
  selecting?: boolean
  checked?: boolean
  thumbnail?: ThumbnailTarget
}>()
defineEmits<{ open: []; press: [event: PointerEvent] }>()
const captionId = useId()
const ending = computed(() => props.directory ? '' : props.name.match(/(?:[_-]\d{2,4})?\.[a-z0-9]{1,5}$/i)?.[0] ?? '')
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
        <span class="file-visual" aria-hidden="true">
          <FileThumbnail v-if="thumbnail" :key="JSON.stringify([thumbnail.dirId, thumbnail.path, thumbnail.resourceVersion])"
            :target="thumbnail" :name="name" />
          <FileGlyph v-else :name="name" :directory="directory" />
        </span>
        <span class="file-copy">
          <bdi class="file-name"><span>{{ name.slice(0, name.length - ending.length) }}</span><span v-if="ending">{{ ending }}</span></bdi>
          <small :id="captionId">{{ caption }}<span v-if="modified" class="file-time"> · {{ modified }}</span></small>
        </span>
        <FileToolIcon v-if="forward" class="file-forward" name="chevron" />
      </component>
    </td>
    <td class="file-row-actions"><slot /></td>
  </tr>
</template>
