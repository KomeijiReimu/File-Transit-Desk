import { ApiError, api } from '@/api'
import type { CreateTokenPayload, TokenInfo } from '@/types'

type ShareCreation =
  | { status: 'created'; token: string; id?: TokenInfo['id'] }
  | { status: 'rejected'; message: string }
  | { status: 'uncertain' }

// 只有 token 字段可以是裸令牌。url/link 必须指向已知分享路由，不能把错误页当作令牌。
export function shareTokenFrom(value: Pick<TokenInfo, 'token' | 'url' | 'link'> | null | undefined): string {
  const token = typeof value?.token === 'string' ? value.token.trim() : ''
  if (/^[A-Za-z0-9_-]+$/.test(token)) return token
  for (const candidate of [value?.url, value?.link]) {
    if (typeof candidate !== 'string') continue
    const address = candidate.trim()
    if (!/^https?:\/\//i.test(address) && !/^\/(?:t|share)\//.test(address)) continue
    try {
      const { pathname } = new URL(address, 'https://share.invalid')
      const match = /^\/(?:share\/([A-Za-z0-9_-]+)|t\/([A-Za-z0-9_-]+)(?:\/(?:download|upload))?)\/?$/.exec(pathname)
      if (match) return match[1] || match[2]
    } catch {
      // 另一个字段仍可能包含可用的地址。
    }
  }
  return ''
}

/** 每次调用只发起一次创建。没有收到有效明文不能证明服务端没有创建。 */
export async function createShare(payload: CreateTokenPayload): Promise<ShareCreation> {
  try {
    const response = await api.createToken(payload)
    const token = shareTokenFrom(response)
    return token ? { status: 'created', token, id: response.id } : { status: 'uncertain' }
  } catch (err) {
    // API 也会在成功响应后因认证状态已更新而抛出此错误，不能断定创建未执行。
    if (err instanceof ApiError && err.status === 409 && err.code === 'session_subject_changed'
      && err.details && typeof err.details === 'object' && 'stale' in err.details && err.details.stale === true) {
      return { status: 'uncertain' }
    }
    if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 499) {
      return { status: 'rejected', message: err.message }
    }
    return { status: 'uncertain' }
  }
}
