import type { ApiError } from '@/api'
import type { PublicUploadLeaseRequest, UploadLeaseResponse, UploadOperation, UploadResponse } from '@/types'
import { buildTransferUrl } from '@/utils'

interface UploadOptions {
  signal?: AbortSignal
  onProgress?: (progress: { loaded: number; total: number; percent: number }) => void
  operationId?: string
  onLeaseNetworkFailure?: () => void
  onCancelled?: () => void
  onUnconfirmed?: (token?: string, cancelSource?: CancelSource) => void
  canStartTransfer?: () => boolean
  headers?: Record<string, string>
  suppressAuthRedirect?: boolean
  withCredentials?: boolean
}

// 断网后自动封存票据不是用户停止上传；回执丢失时，重查仍须区分两者。
export type CancelSource = 'user' | 'automatic'
export type UploadCheckResult = UploadOperation & { autoSealed?: boolean }

interface TransportClient {
  ApiError: typeof ApiError
  responsePayload: (contentType: string, text: string) => unknown
  apiError: (status: number, headers: Pick<Headers, 'get'>, payload: unknown, text: string) => ApiError
  publicRequest: <T>(url: string, options: RequestInit) => Promise<T>
  publicLease: (token: string, payload: PublicUploadLeaseRequest) => Promise<UploadLeaseResponse>
}

function publicMultipartPath(token: string) {
  if (!token || token === '.' || token === '..' || /[\\/]/.test(token)) return undefined
  return `/t/${encodeURIComponent(token)}/upload`
}

function validLease(lease: UploadLeaseResponse, options: UploadOptions, publicToken?: string) {
  const credential = (value: unknown) => typeof value === 'string' && /^[\x21-\x7e]+$/.test(value)
  if (!credential(lease?.lease)) return false
  if (lease.operationToken !== undefined && !credential(lease.operationToken)) return false
  // 公开 multipart 按分享链接独立发布，不会更新 raw 票据的回执。
  if (publicToken !== undefined && lease.operationToken && !lease.rawUploadUrl) return false
  if (lease.operationId !== undefined && options.operationId && lease.operationId !== options.operationId) return false
  const multipart = publicToken === undefined ? '/api/files/upload-by-lease' : publicMultipartPath(publicToken)
  const raw = publicToken === undefined ? '/api/files/upload-raw-by-lease' : '/t/upload-raw-by-lease'
  if (!multipart || (!lease.uploadUrl && !lease.rawUploadUrl)) return false
  return (lease.uploadUrl === undefined || lease.uploadUrl === multipart)
    && (lease.rawUploadUrl === undefined || lease.rawUploadUrl === raw)
}

// 仅包裹签票请求。响应不完整时尚未发出正文，可以在下次人工重试时更换操作 ID。
export async function requestTransferLease(request: () => Promise<UploadLeaseResponse>, options: UploadOptions, ErrorType: typeof ApiError, publicToken?: string) {
  let lease: UploadLeaseResponse
  try {
    lease = await request()
  } catch (error) {
    if (error instanceof ErrorType && error.code !== 'upload_operation_conflict' && !error.aborted) {
      if ((error.status === 0 && (!error.code || error.code === 'response_incomplete')) || error.status === 408 || error.status >= 500) {
        options.onLeaseNetworkFailure?.()
      }
    }
    throw error
  }
  if (!validLease(lease, options, publicToken)) {
    options.onLeaseNetworkFailure?.()
    throw new ErrorType('上传授权信息不完整，请重试。', 0)
  }
  return lease
}

// 文件传输只使用票据或公开链接，不参与 Cookie 会话恢复、重放和登录跳转。
export function createTransferTransport(client: TransportClient) {
  const { ApiError } = client

  async function uploadOperation(token: string, cancel = false): Promise<UploadOperation> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      return await client.publicRequest<UploadOperation>(buildTransferUrl(`/t/upload-operation${cancel ? '/cancel' : ''}`), {
        method: cancel ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: controller.signal,
      })
    } catch {
      return { state: 'unknown' }
    } finally {
      clearTimeout(timeout)
    }
  }

  async function checkUploadOperation(token: string, cancel = false): Promise<UploadCheckResult> {
    const result = await uploadOperation(token, cancel)
    // ready 可能只是请求还在路上。先让服务端封存这张票据，再决定是否允许重试。
    if (result?.state !== 'ready' || cancel) return result
    return { ...await uploadOperation(token, true), autoSealed: true }
  }

  function send(path: string, body: File | FormData, options: UploadOptions, lease?: UploadLeaseResponse) {
    const { signal, onProgress, onUnconfirmed } = options
    return new Promise<UploadResponse>((resolve, reject) => {
      let xhr: XMLHttpRequest
      const abort = () => xhr.abort()
      let settled = false
      function finish() {
        if (settled) return false
        settled = true
        signal?.removeEventListener('abort', abort)
        return true
      }
      async function interrupted(error: ApiError, userCancelled = false) {
        if (!finish()) return
        const token = lease?.operationToken
        if (token) {
          const result = await checkUploadOperation(token, userCancelled)
          if (result?.state === 'completed') return resolve({ ok: true, fileName: result.fileName })
          if (result?.state === 'cancelled') {
            // 显式拒绝仍须由会话处理目标或身份失效，不能被票据状态遮蔽。
            if (!result.autoSealed && error.code !== 'resource_version_changed' && error.code !== 'session_subject_changed') options.onCancelled?.()
            return reject(error)
          }
          if (result?.state === 'failed') return reject(userCancelled ? new ApiError('文件未保存，可重试。', 0) : error)
          if (userCancelled || result?.autoSealed) {
            onUnconfirmed?.(token, userCancelled ? 'user' : 'automatic')
            return reject(error)
          }
        } else if (error.status >= 400 && error.status < 500 && error.status !== 408) {
          // 老版本明确拒绝了请求；断网、取消和网关超时则无法确定是否已保存。
          return reject(error)
        }
        onUnconfirmed?.(token)
        reject(error)
      }
      const cancelled = () => new ApiError('上传已取消。', 0, { aborted: true })
      if (signal?.aborted) {
        if (lease?.operationToken) void interrupted(cancelled(), true)
        else {
          // 老版本没有回执，但此时还没有发送文件正文。
          options.onCancelled?.()
          reject(cancelled())
        }
        return
      }
      try {
        xhr = new XMLHttpRequest()
        signal?.addEventListener('abort', abort, { once: true })
        xhr.open('POST', buildTransferUrl(path))
        xhr.timeout = 0
        xhr.withCredentials = false
        for (const [key, value] of Object.entries(options.headers || {})) {
          if (!/^(authorization|x-session-binding)$/i.test(key)) xhr.setRequestHeader(key, value)
        }
        if (lease) xhr.setRequestHeader('Authorization', `Bearer ${lease.lease}`)
        xhr.upload.onprogress = (event) => {
          if (settled) return
          const total = event.lengthComputable && event.total > 0 ? event.total : 0
          const loaded = event.loaded || 0
          const percent = total ? Math.min(100, Math.round(loaded / total * 100)) : 0
          onProgress?.({ loaded, total, percent })
        }
        xhr.onerror = () => interrupted(new ApiError('上传连接中断。', 0))
        xhr.onabort = () => signal?.aborted ? interrupted(cancelled(), true) : interrupted(new ApiError('上传连接中断。', 0))
        xhr.onload = () => {
          const text = xhr.responseText || ''
          const payload = client.responsePayload(xhr.getResponseHeader('content-type') || '', text)
          if (xhr.status < 200 || xhr.status >= 300) {
            return interrupted(client.apiError(xhr.status, { get: (key) => xhr.getResponseHeader(key) }, payload, text))
          }
          if (!payload || typeof payload !== 'object' || !('ok' in payload) || payload.ok !== true) {
            return interrupted(new ApiError('无法确认上传结果。', 0))
          }
          if (finish()) resolve(payload as UploadResponse)
        }
        xhr.send(body)
      } catch (error) {
        const failure = new ApiError('上传请求无法发送。', 0, error)
        if (lease?.operationToken) void interrupted(failure)
        else if (finish()) reject(failure)
      }
    })
  }

  function multipart(path: string, file: File, options: UploadOptions, lease?: UploadLeaseResponse) {
    const form = new FormData()
    form.append('files', file)
    return send(path, form, options, lease)
  }

  function sendByLease(lease: UploadLeaseResponse, file: File, options: UploadOptions) {
    if (lease.rawUploadUrl) return send(lease.rawUploadUrl, file, options, lease)
    return multipart(lease.uploadUrl, file, options, lease)
  }

  function uploadByLease(lease: UploadLeaseResponse, file: File, options: UploadOptions = {}) {
    if (!validLease(lease, options)) return Promise.reject(new ApiError('上传授权信息无效。', 0))
    return sendByLease(lease, file, options)
  }

  async function publicUpload(token: string, file: File, options: UploadOptions = {}) {
    const checkLink = () => {
      if (options.canStartTransfer && !options.canStartTransfer()) throw new ApiError('分享链接已切换，上传未开始。', 0)
    }
    let lease: UploadLeaseResponse
    try {
      lease = await requestTransferLease(() => client.publicLease(token, {
        fileName: file.name, fileSize: file.size, operationId: options.operationId,
      }), options, ApiError, token)
    } catch (error) {
      // 只有申请票据的接口不存在才走旧入口。文件一旦发出，绝不自动改用另一条上传路径。
      if (!(error instanceof ApiError) || error.code === 'response_incomplete' || (error.status !== 404 && error.status !== 405)) throw error
      const path = publicMultipartPath(token)
      if (!path) throw error
      checkLink()
      return multipart(path, file, options)
    }
    checkLink()
    return sendByLease(lease, file, options)
  }

  return { uploadByLease, publicUpload, checkUploadOperation }
}
