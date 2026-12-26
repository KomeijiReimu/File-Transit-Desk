import { describe, expect, it, vi } from 'vitest'
import {
  createUploadItem,
  reconcileConservativeUploadedBytes,
  useUploadQueue,
  type UploadItem,
  type UploadRunOptions,
} from '@/composables/useUploadQueue'

function file(name: string, size = 4) {
  return new File(['x'.repeat(size)], name)
}

function item(name: string, size = 4) {
  return createUploadItem(name, file(name, size))
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function queueWith(uploadFile: (item: UploadItem, options: UploadRunOptions) => Promise<void>, overrides: Partial<Parameters<typeof useUploadQueue>[0]> = {}) {
  const releases: ReturnType<typeof vi.fn>[] = []
  const acquireHold = vi.fn(() => {
    const release = vi.fn()
    releases.push(release)
    return release
  })
  const queue = useUploadQueue({
    uploadFile,
    acquireHold,
    errorMessage: (error) => error instanceof Error ? error.message : '失败',
    ...overrides,
  })
  return { ...queue, acquireHold, releases }
}

describe('useUploadQueue', () => {
  it('derives zero-byte progress and the batch summary again after a single retry', async () => {
    const finished = vi.fn()
    const upload = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('失败')).mockResolvedValueOnce(undefined)
    const state = queueWith(upload, { onBatchFinished: finished })
    state.add(item('a', 0))
    state.add(item('b', 0))
    await state.uploadAll()
    expect(state.overallProgress.value).toBe(50)
    expect(state.summary.value).toContain('1 个失败')
    await state.retry(state.queue.value[1])
    expect(state.overallProgress.value).toBe(100)
    expect(state.summary.value).not.toContain('失败')
    expect(finished).toHaveBeenLastCalledWith(expect.objectContaining({ succeeded: 2, failed: 0, pending: 0 }))
    expect(upload.mock.calls[1][1].operationId).toMatch(/^[0-9a-f]{32}$/)
    expect(upload.mock.calls[1][1].operationId).toBe(upload.mock.calls[2][1].operationId)
    expect(upload.mock.calls[0][1].operationId).not.toBe(upload.mock.calls[1][1].operationId)
  })

  it('offers a way to verify delivery without a receipt or permission to list the target', async () => {
    const upload = vi.fn(async (_entry: UploadItem, options: UploadRunOptions) => {
      options.onUnconfirmed()
      throw new Error('连接中断')
    })
    const state = queueWith(upload)
    state.add(item('a'))
    await state.uploadAll()
    const entry = state.queue.value[0]
    expect(entry.status).toBe('unknown')
    expect(entry.error).toContain('联系接收方确认')
    expect(await state.retry(entry)).toBe(false)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it.each(['completed', 'cancelled', 'failed'] as const)('does not resubmit before a definitive %s result', async (terminal) => {
    const checkOperation = vi.fn().mockResolvedValueOnce({ state: 'committing' }).mockResolvedValueOnce({ state: terminal, fileName: 'saved.txt' })
    const upload = vi.fn(async (_entry: UploadItem, options: UploadRunOptions) => {
      options.onUnconfirmed('receipt')
      throw new Error('连接中断')
    })
    const state = queueWith(upload, { checkOperation })
    state.add(item('a'))
    const entry = state.queue.value[0]
    await state.uploadAll()
    expect(entry.status).toBe('unknown')
    await state.recheck(entry)
    expect(await state.retry(entry)).toBe(false)
    await state.uploadAll()
    expect(upload).toHaveBeenCalledTimes(1)
    await state.recheck(entry)
    expect(checkOperation).toHaveBeenCalledWith('receipt')
    expect(entry.status).toBe(({ completed: 'success', cancelled: 'cancelled', failed: 'error' })[terminal])
    expect(state.hasPendingUploads.value).toBe(terminal !== 'completed')
    if (terminal === 'completed') expect(entry.savedName).toBe('saved.txt')
    if (terminal === 'cancelled') {
      expect(entry.error).toBeUndefined()
      expect(state.cancelledCount.value).toBe(1)
      expect(state.failedCount.value).toBe(0)
    }
  })

  it('uploads every pending item serially when no batch identity is configured', async () => {
    let active = 0
    let maxActive = 0
    const calls: string[] = []
    const identities: Array<string | undefined> = []
    const state = queueWith(async (entry, options) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      calls.push(entry.id)
      identities.push(options.batchIdentity)
      await Promise.resolve()
      active -= 1
    })
    state.add(item('a'))
    state.add(item('b'))

    await state.uploadAll()

    expect(calls).toEqual(['a', 'b'])
    expect(identities).toEqual([undefined, undefined])
    expect(maxActive).toBe(1)
    expect(state.queue.value.map((entry) => entry.status)).toEqual(['success', 'success'])
  })

  it('pins one identity for the batch and stops pending items when it changes', async () => {
    let binding: string | undefined = 'binding-a'
    const onBatchIdentityMismatch = vi.fn()
    const uploadFile = vi.fn(async (entry: UploadItem, options: UploadRunOptions) => {
      expect(options.batchIdentity).toBe('binding-a')
      if (entry.id === 'a') {
        binding = undefined
        throw new Error('subject_changed')
      }
    })
    const state = queueWith(uploadFile, {
      getBatchIdentity: () => binding,
      onBatchIdentityMismatch,
    })
    state.add(item('a'))
    state.add(item('b'))

    await state.uploadAll()

    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(state.queue.value[0]).toMatchObject({ status: 'error', error: 'subject_changed' })
    expect(state.queue.value[1].status).toBe('queued')
    expect(state.queue.value[1].error).toBeUndefined()
    expect(state.stopRequested.value).toBe(true)
    expect(onBatchIdentityMismatch).toHaveBeenCalledTimes(1)
    expect(onBatchIdentityMismatch).toHaveBeenCalledWith({
      capturedIdentity: 'binding-a',
      currentIdentity: undefined,
    })
  })

  it('rechecks identity after async between-item work before starting the next item', async () => {
    let binding: string | undefined = 'binding-a'
    const betweenItems = deferred()
    const continueBatch = deferred()
    const onBatchIdentityMismatch = vi.fn()
    const uploadFile = vi.fn(async () => {})
    const state = queueWith(uploadFile, {
      getBatchIdentity: () => binding,
      onBatchIdentityMismatch,
      shouldStopBatch: async (entry) => {
        if (entry.id === 'a') {
          betweenItems.resolve()
          await continueBatch.promise
        }
        return false
      },
    })
    state.add(item('a'))
    state.add(item('b'))

    const running = state.uploadAll()
    await betweenItems.promise
    binding = 'binding-b'
    continueBatch.resolve()
    await running

    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(state.queue.value.map((entry) => entry.status)).toEqual(['success', 'queued'])
    expect(onBatchIdentityMismatch).toHaveBeenCalledTimes(1)
  })

  it('does not start a batch or retry when the configured identity is missing', async () => {
    let binding: string | undefined
    const uploadFile = vi.fn(async () => {})
    const onBatchIdentityMismatch = vi.fn()
    const state = queueWith(uploadFile, {
      getBatchIdentity: () => binding,
      onBatchIdentityMismatch,
    })
    const entry = item('a')
    state.add(entry)

    await expect(state.uploadAll()).resolves.toBe(false)
    expect(uploadFile).not.toHaveBeenCalled()
    expect(entry.status).toBe('queued')
    expect(onBatchIdentityMismatch).toHaveBeenCalledTimes(1)

    onBatchIdentityMismatch.mockClear()
    entry.status = 'error'
    entry.error = '先前失败'
    await expect(state.retry(entry)).resolves.toBe(false)
    expect(uploadFile).not.toHaveBeenCalled()
    expect(entry).toMatchObject({ status: 'error', error: '先前失败' })
    expect(onBatchIdentityMismatch).toHaveBeenCalledTimes(1)
  })

  it('continues to the second item after the first upload fails', async () => {
    const state = queueWith(vi.fn(async (entry) => {
      if (entry.id === 'a') throw new Error('首项失败')
    }))
    state.add(item('a'))
    state.add(item('b'))

    await state.uploadAll()

    expect(state.queue.value[0]).toMatchObject({ status: 'error', error: '首项失败' })
    expect(state.queue.value[1].status).toBe('success')
  })

  it('canceling the current item stops the batch before later items start', async () => {
    const started: string[] = []
    const finished = vi.fn()
    const state = queueWith((entry, { signal, onCancelled }) => new Promise<void>((resolve, reject) => {
      started.push(entry.id)
      if (started.length > 1) return resolve()
      signal.addEventListener('abort', () => {
        onCancelled()
        reject(new Error('aborted'))
      }, { once: true })
    }), { onBatchFinished: finished })
    state.add(item('a'))
    state.add(item('b'))

    const run = state.uploadAll()
    await Promise.resolve()
    expect(state.cancelCurrent()).toBe(true)
    await run

    expect(started).toEqual(['a'])
    const [first] = state.queue.value
    const id = first.operationId
    expect(first.status).toBe('cancelled')
    expect(first.error).toBeUndefined()
    expect(state.queue.value[1].status).toBe('queued')
    expect(state.summary.value).toBe('已完成 0 / 2 · 1 个已取消 · 本轮已停止，1 个未发送')
    expect(state.batchAction.value).toBe('上传 1 项，重试 1 项')
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ cancelled: 1, failed: 0, pending: 2, stopped: true }))
    await state.uploadAll()
    expect(started).toEqual(['a', 'a', 'b'])
    expect(state.stoppedNote.value).toBe('')
    expect(first.operationId).toBe(id)
    expect(state.cancelledCount.value).toBe(0)
    expect(state.finishedCount.value).toBe(2)
  })

  it.each(['upload_operation_conflict', 'unconfirmed', 'completed', 'failed'] as const)(
    'does not infer cancellation from an abort when the outcome is %s', async outcome => {
      const state = queueWith(async (_item, options) => {
        await Promise.resolve()
        if (outcome === 'completed') return
        if (outcome === 'unconfirmed') options.onUnconfirmed('receipt')
        throw Object.assign(new Error('上传已取消。'), { code: outcome })
      })
      state.add(item('a'))
      state.add(item('b'))
      const run = state.uploadAll()
      expect(state.cancelCurrent()).toBe(true)
      await run
      const [first, next] = state.queue.value
      expect(first.status).toBe(outcome === 'completed' ? 'success' : outcome === 'failed' ? 'error' : 'unknown')
      expect(state.cancelledCount.value).toBe(0)
      expect(next.status).toBe('queued')
      expect(state.stoppedNote.value).toBe('本轮已停止，1 个未发送')
      if (first.status === 'unknown') expect(await state.retry(first)).toBe(false)
      state.add(item('later'))
      expect(state.stoppedNote.value).toBe('本轮已停止，1 个未发送')
      state.remove(next.id)
      expect(state.stoppedNote.value).toBe('')
    },
  )

  it.each(['automatic', 'user', undefined] as const)('remembers cancellation provenance across uncertain receipts (initial=%s)', async initial => {
    const checkOperation = vi.fn().mockResolvedValueOnce({ state: 'unknown', autoSealed: initial !== 'automatic' })
      .mockResolvedValueOnce({ state: 'cancelled' })
    const state = queueWith(async (_item, options) => {
      options.onUnconfirmed('receipt', initial)
      throw new Error('network error')
    }, { checkOperation })
    state.add(item('a'))
    await state.uploadAll()
    const [entry] = state.queue.value
    await state.recheck(entry)
    expect(entry.status).toBe('unknown')
    await state.recheck(entry)
    expect(entry.status).toBe(initial === 'user' ? 'cancelled' : 'error')
    expect(state.outcomeSummary.value).toBe(initial === 'user' ? '1 个已取消' : '1 个失败')
    expect(entry.operationToken).toBeUndefined()
  })

  it('retries an error item with a fresh controller and clears it afterward', async () => {
    const controllers: AbortSignal[] = []
    let attempt = 0
    const state = queueWith(vi.fn(async (_entry, options) => {
      controllers.push(options.signal)
      attempt += 1
      if (attempt === 1) throw new Error('失败')
    }))
    const entry = item('a')
    state.add(entry)
    await state.uploadAll()
    expect(entry.controller).toBeUndefined()

    await state.retry(entry)

    expect(entry.status).toBe('success')
    expect(entry.controller).toBeUndefined()
    expect(controllers).toHaveLength(2)
    expect(controllers[0]).not.toBe(controllers[1])
  })

  it('never retransmits a successful item', async () => {
    const uploadFile = vi.fn(async () => {})
    const state = queueWith(uploadFile)
    const entry = item('a')
    state.add(entry)
    await state.uploadAll()

    expect(await state.retry(entry)).toBe(false)
    await state.uploadAll()
    expect(uploadFile).toHaveBeenCalledTimes(1)
  })

  it('rejects concurrent uploadAll and retry flows', async () => {
    const pending = deferred()
    const state = queueWith(() => pending.promise)
    const first = item('a')
    const second = item('b')
    state.add(first)
    state.add(second)

    const running = state.uploadAll()
    await Promise.resolve()
    expect(await state.uploadAll()).toBe(false)
    expect(await state.retry(second)).toBe(false)
    pending.resolve()
    await running
  })

  it('rejects add, remove and clear while a deferred success callback keeps the batch busy', async () => {
    const callbackStarted = deferred()
    const finishCallback = deferred()
    const state = queueWith(async () => {}, {
      onItemSuccess: async () => {
        callbackStarted.resolve()
        await finishCallback.promise
      },
    })
    const first = item('a')
    const second = item('b')
    state.add(first)
    state.add(second)

    const running = state.uploadAll()
    await callbackStarted.promise
    expect(state.busy.value).toBe(true)
    expect(state.add(item('c'))).toBe(false)
    expect(state.remove('b')).toBe(false)
    expect(state.clear()).toBe(false)

    finishCallback.resolve()
    await running
  })

  it('calculates progress, instant speed, average speed and ETA', async () => {
    let now = 1_000
    const state = queueWith(async (_entry, { onProgress }) => {
      onProgress({ loaded: 20, total: 100, percent: 20 })
      now = 2_000
      onProgress({ loaded: 60, total: 100, percent: 60 })
      throw new Error('保留进度用于断言')
    }, { now: () => now })
    const entry = item('a', 100)
    state.add(entry)

    await state.uploadAll()

    expect(entry.loaded).toBe(60)
    expect(entry.progress).toBe(60)
    expect(entry.speedBps).toBeGreaterThan(0)
    expect(entry.averageSpeedBps).toBeCloseTo(60)
    expect(entry.etaSeconds).toBeCloseTo(2 / 3)
  })

  it('exposes overall byte and completion statistics', async () => {
    const second = deferred()
    const secondStarted = deferred()
    const state = queueWith(async (entry, { onProgress }) => {
      if (entry.id === 'b') {
        onProgress({ loaded: 5, total: 10, percent: 50 })
        secondStarted.resolve()
        await second.promise
      }
    })
    state.add(item('a', 10))
    state.add(item('b', 10))
    const running = state.uploadAll()
    await secondStarted.promise

    expect(state.totalBytes.value).toBe(20)
    expect(state.finishedCount.value).toBe(1)
    expect(state.finishedBytes.value).toBe(15)
    expect(state.overallProgress.value).toBe(75)
    second.resolve()
    await running
  })

  it('releases its hold exactly once after success, failure and dispose', async () => {
    const state = queueWith(async () => { throw new Error('失败') })
    state.add(item('a'))
    await state.uploadAll()
    expect(state.releases[0]).toHaveBeenCalledTimes(1)

    const pending = deferred()
    const active = queueWith(() => pending.promise)
    active.add(item('b'))
    const running = active.uploadAll()
    await Promise.resolve()
    active.dispose()
    pending.resolve()
    await running
    expect(active.releases[0]).toHaveBeenCalledTimes(1)
  })

  it('dispose does not abort an established upload and suppresses later UI callbacks', async () => {
    const uploadStarted = deferred()
    const finishUpload = deferred()
    const onItemSuccess = vi.fn()
    const shouldStopBatch = vi.fn()
    const onBatchFinished = vi.fn()
    let signal: AbortSignal | undefined
    const state = queueWith(async (_entry, options) => {
      signal = options.signal
      uploadStarted.resolve()
      await finishUpload.promise
    }, { onItemSuccess, shouldStopBatch, onBatchFinished })
    state.add(item('a'))

    const running = state.uploadAll()
    await uploadStarted.promise
    state.dispose()
    expect(signal?.aborted).toBe(false)
    finishUpload.resolve()
    await running

    expect(state.queue.value[0].status).toBe('success')
    expect(onItemSuccess).not.toHaveBeenCalled()
    expect(shouldStopBatch).not.toHaveBeenCalled()
    expect(onBatchFinished).not.toHaveBeenCalled()
    expect(state.releases[0]).toHaveBeenCalledTimes(1)
  })

  it('allows an authorized upload to finish after identity change and dispose without starting the next item', async () => {
    let binding: string | undefined = 'binding-a'
    const uploadStarted = deferred()
    const finishUpload = deferred()
    const onBatchIdentityMismatch = vi.fn()
    const onBatchFinished = vi.fn()
    let signal: AbortSignal | undefined
    const uploadFile = vi.fn(async (entry: UploadItem, options: UploadRunOptions) => {
      if (entry.id === 'a') {
        signal = options.signal
        uploadStarted.resolve()
        await finishUpload.promise
      }
    })
    const state = queueWith(uploadFile, {
      getBatchIdentity: () => binding,
      onBatchIdentityMismatch,
      onBatchFinished,
    })
    const first = item('a')
    const second = item('b')
    state.add(first)
    state.add(second)

    const running = state.uploadAll()
    await uploadStarted.promise
    binding = 'binding-b'
    state.dispose()
    expect(signal?.aborted).toBe(false)
    finishUpload.resolve()
    await running

    expect(first.status).toBe('success')
    expect(second.status).toBe('queued')
    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(onBatchIdentityMismatch).not.toHaveBeenCalled()
    expect(onBatchFinished).not.toHaveBeenCalled()
    expect(state.releases[0]).toHaveBeenCalledTimes(1)
  })

  it('keeps upload success when success or batch callbacks fail', async () => {
    const state = queueWith(async () => {}, {
      onItemSuccess: async () => { throw new Error('刷新失败') },
      shouldStopBatch: async () => { throw new Error('停止判断失败') },
      onBatchFinished: async () => { throw new Error('通知失败') },
    })
    state.add(item('a'))
    state.add(item('b'))

    await expect(state.uploadAll()).resolves.toBe(true)
    expect(state.queue.value.every((entry) => entry.status === 'success')).toBe(true)
  })

  it('stops before an unauthorized next item when shouldStopBatch requests it', async () => {
    const uploadFile = vi.fn(async () => {})
    const shouldStopBatch = vi.fn(() => true)
    const state = queueWith(uploadFile, { shouldStopBatch })
    state.add(item('authorized'))
    state.add(item('needs-session'))

    await state.uploadAll()

    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(state.queue.value.map((entry) => entry.status)).toEqual(['success', 'queued'])
    expect(state.stopRequested.value).toBe(true)
  })

  it('removes only inactive items and clears an idle queue', async () => {
    const pending = deferred()
    const state = queueWith(() => pending.promise)
    const entry = item('a')
    state.add(entry)
    const running = state.uploadAll()
    await Promise.resolve()
    expect(state.remove('a')).toBe(false)
    pending.resolve()
    await running
    expect(state.remove('a')).toBe(true)
    expect(state.clear()).toBe(true)
  })

  it('preserves local successful bytes until refreshed server usage catches up', () => {
    expect(reconcileConservativeUploadedBytes(100, 50, 120)).toBe(30)
    expect(reconcileConservativeUploadedBytes(100, 50, 150)).toBe(0)
    expect(reconcileConservativeUploadedBytes(100, 50, 200)).toBe(0)
  })
})
