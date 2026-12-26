<script setup lang="ts">
import { computed, ref, watch, type DeepReadonly } from 'vue'
import type { OfficePreview } from '@/types'
import FileToolIcon from './FileToolIcon.vue'

const props = defineProps<{ source: DeepReadonly<OfficePreview>; name: string }>()
const index = ref(0)
const reading = ref<HTMLElement>()
const page = computed(() => props.source.pages[index.value])
const columns = computed(() => page.value?.rows?.reduce((max, row) => Math.max(max, row.length), 0) ?? 0)

function columnName(column: number) {
  let name = ''
  while (column > 0) {
    column--
    name = String.fromCharCode(65 + column % 26) + name
    column = Math.floor(column / 26)
  }
  return name
}

function move(next: number) {
  if (!props.source.pages[next]) return
  index.value = next
  if (reading.value) reading.value.scrollTop = 0
}

watch(() => props.source, () => move(0))
</script>

<template>
  <div v-if="page" class="document-preview">
    <div ref="reading" class="document-reading" role="region" aria-label="文档内容" tabindex="0">
      <strong><bdi>{{ name }}</bdi></strong>
      <p>{{ page.rows ? '部分工作表可能未显示。公式结果可能为空或不是最新值，日期可能显示为数字。' : '只预览文字，不显示原排版和插图。部分文字或页面可能未显示。' }}</p>
      <p v-if="source.truncated" class="document-cut">仅预览部分内容。下载文件可查看完整文档。</p>
      <h3><template v-if="page.rows">工作表：</template><bdi class="document-title">{{ page.title }}</bdi></h3>
      <div v-if="page.rows" :key="index" class="document-table" role="region" :aria-label="`工作表 ${page.title}`" tabindex="0">
        <table :aria-label="page.title">
          <thead><tr><th scope="col">行</th><th v-for="col in columns" :key="col" scope="col">{{ columnName(col) }}</th></tr></thead>
          <tbody>
            <tr v-for="(row, rowIndex) in page.rows" :key="rowIndex">
              <th scope="row">{{ rowIndex + 1 }}</th>
              <td v-for="col in columns" :key="col"><bdi>{{ row[col - 1] }}</bdi></td>
            </tr>
          </tbody>
        </table>
      </div>
      <pre v-else>{{ page.text }}</pre>
    </div>
    <div v-if="source.pages.length > 1" class="document-pages">
      <button type="button" class="file-tool" aria-label="上一页" :aria-description="source.pages[index - 1]?.title"
        :aria-disabled="index === 0" @click="move(index - 1)"><FileToolIcon name="back" /><span>上一页</span></button>
      <span role="status" aria-atomic="true">预览 {{ index + 1 }}/{{ source.pages.length }}<span class="visually-hidden">，{{ page.title }}</span></span>
      <button type="button" class="file-tool" aria-label="下一页" :aria-description="source.pages[index + 1]?.title"
        :aria-disabled="index === source.pages.length - 1" @click="move(index + 1)"><span>下一页</span><FileToolIcon name="chevron" /></button>
    </div>
  </div>
</template>
