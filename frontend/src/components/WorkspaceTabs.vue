<script setup lang="ts">
import { authState } from '@/auth'

defineProps<{ count?: number }>()
</script>

<template>
  <nav class="workspace-tabs" aria-label="主导航">
    <RouterLink to="/files">共享文件<small v-if="count != null">{{ count }}</small></RouterLink>
    <RouterLink to="/upload">上传</RouterLink>
    <RouterLink v-if="authState.user && (authState.user.authMethod !== 'visitor' || (authState.role === 'user' && authState.user.visitorChat === true))" to="/chat">交流</RouterLink>
  </nav>
</template>
