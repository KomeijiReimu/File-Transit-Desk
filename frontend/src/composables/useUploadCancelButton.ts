import { computed, type ComputedRef } from 'vue'
import type { UploadItem } from './useUploadQueue'

export function useUploadCancelButton<T extends UploadItem>(
  currentUpload: ComputedRef<T | undefined>,
  cancel: (item: T) => boolean,
) {
  return computed(() => {
    const item = currentUpload.value
    const controller = item?.controller
    if (!item || !controller) return

    // 同一文件重试也要更换按钮，避免在旧按钮上按下、在新请求上松开。
    return {
      key: Symbol('upload-attempt'),
      attrs: {
        'aria-description': item.file.name,
        onClick() {
          // 队列可能已经切换，但 Vue 还没更新 DOM。
          if (currentUpload.value === item && item.controller === controller) cancel(item)
        },
      },
    }
  })
}
