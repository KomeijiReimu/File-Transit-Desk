<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ name: string; directory?: boolean }>()

// 文件图标只表示类型；是否允许打开或预览由当前共享位置决定。
const kind = computed(() => {
  if (props.directory) return 'folder'
  if (/\.pdf$/i.test(props.name)) return 'pdf'
  if (/\.(png|jpe?g|gif|webp|avif|heic|bmp|tiff?)$/i.test(props.name)) return 'photo'
  if (/\.(mp3|wav|m4a|ogg|oga|flac|opus|aac)$/i.test(props.name)) return 'music'
  if (/\.(mp4|webm|ogv|m4v|mov|avi|mkv)$/i.test(props.name)) return 'video'
  if (/\.(zip|rar|7z|tar|gz|tgz|xz|bz2|zst)$/i.test(props.name)) return 'archive'
  return 'file'
})

const paths = {
  file: 'M6.5 2.5h7.8l5.2 5.2v11.8a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2Zm7.5 0v6h5.5M8 13h8m-8 4h5',
  archive: 'M4 8h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM3 3h18v5H3ZM10 12h4',
  photo: 'M4.5 4h15q1.5 0 1.5 1.5v13q0 1.5-1.5 1.5h-15Q3 20 3 18.5v-13Q3 4 4.5 4ZM3 17l5-4.5 4 3 4.5-5 4.5 4M10 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
  video: 'M10 7v10l7-5ZM21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z',
  music: 'M9 17.5V5l11-2v12.5M9 17.5a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Zm11-2a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Z',
}
</script>

<template>
  <span class="file-glyph" :data-kind="kind" aria-hidden="true">
    <i />
    <b>
      <svg v-if="kind !== 'folder' && kind !== 'pdf'" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" focusable="false">
        <path :d="paths[kind]" />
      </svg>
    </b>
  </span>
</template>

<style scoped>
.file-glyph {
  --light: #97b9ff;
  --deep: #4163dc;
  flex: none;
  position: relative;
  display: grid;
  place-items: center;
  width: var(--file-glyph-size, 44px);
  aspect-ratio: 44 / 46;
  color: #fff;
}
[data-kind='video'] { --light: #bd95ff; --deep: #7855d6; }
[data-kind='archive'] { --light: #ffd38c; --deep: #d68135; }
[data-kind='pdf'] { --light: #ff9e96; --deep: #ea445d; }
[data-kind='photo'] { --light: #78b8ff; --deep: #4460ce; }
[data-kind='music'] { --light: #ff9fc8; --deep: #bb447c; }
.file-glyph :is(i, b) {
  position: absolute;
  border-radius: 26%;
  border: 1px solid #ffffff8f;
  box-shadow: inset 0 1px #ffffff61, 0 4px 8px -3px color-mix(in srgb, var(--deep) 39%, transparent);
}
i {
  width: 74%;
  height: 86%;
  background: linear-gradient(160deg, var(--light), var(--deep));
  transform: translate(2px, -2px) rotate(9deg);
}
b {
  display: grid;
  place-items: center;
  width: 82%;
  height: 85%;
  transform: translate(-2px, 2px) rotate(-4deg);
  background: linear-gradient(142deg, #ffffff50, transparent 34% 68%, #ffffff35),
    linear-gradient(145deg, color-mix(in srgb, var(--light), #fff 18%), var(--deep));
}
svg { width: 62%; }
[data-kind='pdf'] b::after {
  content: 'PDF';
  font: 750 calc(var(--file-glyph-size, 44px) * .26) 'Avenir Next', 'Segoe UI Variable', 'Noto Sans', sans-serif;
  text-shadow: 0 1px 1px #0002;
}
[data-kind='folder'] i {
  width: 95%; height: 74%;
  border: 0;
  border-radius: 7px;
  transform: translateY(1px);
  background: linear-gradient(165deg, #6888fd, #3c54e7);
  clip-path: polygon(0 0, 40% 0, 51% 13%, 100% 13%, 100% 100%, 0 100%);
}
[data-kind='folder'] b {
  width: 98%; height: 57%;
  border-radius: 6px 6px 9px 9px;
  background: linear-gradient(165deg, #bcdcff 4%, #739afe 32%, #5070ee 85%);
  transform: translateY(6px) skewX(-6deg);
  box-shadow: -1px -4px 0 -1px #f0f6ff, 0 5px 9px -5px #345bd599;
}
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  b { transition: transform .42s var(--ft-spring, cubic-bezier(.22, 1.42, .3, 1)); }
  button:enabled:hover .file-glyph:not([data-kind='folder']) b { transform: translate(-4px, 1px) rotate(-13deg); }
  button:enabled:hover .file-glyph[data-kind='folder'] b { transform: translateY(7px) skewX(-10deg) scaleY(.85); }
}
</style>
