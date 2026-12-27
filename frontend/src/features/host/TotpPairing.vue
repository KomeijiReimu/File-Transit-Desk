<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'
import { toDataURL } from 'qrcode'
import type { TotpSetup } from './control'

const props = defineProps<{ setup: TotpSetup; invalid: boolean }>()
const code = defineModel<string>({ required: true })
const panel = ref<HTMLElement>()
const codeInput = ref<HTMLInputElement>()
const secretInput = ref<HTMLTextAreaElement>()
const qr = ref('')
const failed = ref(false)
const manual = ref(false)

onMounted(() => panel.value?.scrollIntoView?.({ block: 'nearest' }))

watch(() => props.setup, async (setup, _, invalidate) => {
  let current = true
  invalidate(() => { current = false })
  qr.value = ''
  failed.value = manual.value = false
  try {
    const image = await toDataURL(setup.uri, { margin: 4, width: 512, errorCorrectionLevel: 'M' })
    if (current) qr.value = image
  } catch {
    if (current) failed.value = manual.value = true
  }
}, { immediate: true })

function switchMethod() {
  manual.value = !manual.value
  if (manual.value) void nextTick(() => secretInput.value?.focus())
}

defineExpose({ focusCode: () => codeInput.value?.focus() })
</script>

<template>
  <div ref="panel" class="hd-account-fields hd-pairing" role="group" aria-label="绑定验证器">
    <div v-if="!manual" class="hd-pairing-qr">
      <img v-if="qr" :src="qr" alt="绑定验证器二维码" draggable="false" />
      <small v-else role="status">正在生成二维码…</small>
    </div>
    <div class="hd-pairing-info">
      <div>
        <small v-if="failed" role="status">无法生成二维码，请手动输入密钥。</small>
        <p>{{ manual ? '在验证器中添加基于时间的密钥。' : '用验证器扫描二维码。' }}</p>
        <small>请勿分享二维码或密钥。</small>
      </div>
      <button v-if="!failed" type="button" class="hd-inline" @click="switchMethod">{{ manual ? '显示二维码' : '手动输入密钥' }}</button>
      <textarea v-if="manual" id="hd-totp-secret" ref="secretInput" :value="setup.secret" aria-label="验证器密钥" rows="2"
        readonly autocomplete="off" spellcheck="false" @focus="secretInput?.select()" />
      <label>动态验证码
        <input id="hd-totp-code" ref="codeInput" v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code"
          maxlength="6" placeholder="输入 6 位数字后保存" aria-required="true" :aria-invalid="invalid"
          :aria-describedby="invalid ? 'hd-settings-error' : undefined" />
      </label>
    </div>
  </div>
</template>

<style scoped>
.hd-pairing { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 18px; margin-top: 12px; }
.hd-pairing-qr { display: grid; place-items: center; width: min(100%, 184px); aspect-ratio: 1; margin-inline: auto; }
.hd-pairing-qr img { display: block; width: 100%; border-radius: 12px; forced-color-adjust: none; }
.hd-pairing-info { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1 1 205px; min-width: 0; gap: 8px; font-size: .91rem; }
.hd-pairing-info button { justify-self: start; margin-left: -10px; }
.hd-pairing-info textarea { font-family: ui-monospace, monospace; overflow-wrap: anywhere; user-select: all; }
.hd-pairing-info input { font-variant-numeric: tabular-nums; }
</style>
