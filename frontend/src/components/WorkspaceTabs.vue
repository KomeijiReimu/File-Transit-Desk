<script setup lang="ts">
import { authState } from '@/auth'
import AppIcon from '@/components/AppIcon.vue'

defineProps<{ count?: number; actionsOnly?: boolean; homeLink?: boolean }>()
</script>

<template>
  <nav class="workspace-tabs" :class="{ 'file-inbox-nav': actionsOnly }" aria-label="主导航">
    <RouterLink v-if="!actionsOnly" to="/files">{{ homeLink ? '首页' : '共享文件' }}<small v-if="count != null">{{ count }}</small></RouterLink>
    <RouterLink to="/upload">
      <AppIcon v-if="actionsOnly" name="transmit" :size="18" />{{ actionsOnly ? '查看上传' : '上传' }}
    </RouterLink>
    <RouterLink v-if="authState.user && (authState.user.authMethod !== 'visitor' || (authState.role === 'user' && authState.user.visitorChat === true))" to="/chat">
      <AppIcon v-if="actionsOnly" name="message-circle" :size="18" />交流
    </RouterLink>
  </nav>
</template>
