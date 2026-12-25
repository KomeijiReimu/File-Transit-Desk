<script setup lang="ts">
import AppIcon from '@/components/AppIcon.vue'
import { setTheme, theme } from './theme'

const options = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
  { value: 'auto', label: '自动', icon: 'monitor' },
] as const
</script>

<template>
  <div class="theme-switch" role="group" aria-label="外观" :data-preference="theme">
    <button
      v-for="item in options" :key="item.value" type="button"
      :aria-label="item.value === 'auto' ? '跟随系统' : item.label" :title="item.value === 'auto' ? '跟随系统' : item.label"
      :aria-pressed="theme === item.value" @click="setTheme(item.value)"
    >
      <AppIcon :name="item.icon" :size="17" />
      <span>{{ item.label }}</span>
    </button>
  </div>
</template>
