// 封面下载与 Base64 转换（LRU 缓存）
import { awaitOperation } from 'echo:plugin-sdk'
import { COVER_SIZE, COVER_TIMEOUT_MS, MAX_COVER_BYTES, MAX_COVER_CACHE_SIZE } from './constants.mjs'
import { bytesToBase64, normalizeCoverUrl, stripDataUrlPrefix, toBytes } from './utils.mjs'

export function rememberCoverBase64(state, url, base64) {
  if (!url || !base64) return
  state.coverBase64Cache.set(url, base64)
  if (state.coverBase64Cache.size <= MAX_COVER_CACHE_SIZE) return

  // 淘汰最早的缓存项
  const firstKey = state.coverBase64Cache.keys().next().value
  if (firstKey) state.coverBase64Cache.delete(firstKey)
}

export async function fetchCoverBase64(state, ctx, url) {
  const normalizedUrl = normalizeCoverUrl(url, COVER_SIZE)
  if (!normalizedUrl) return ''

  // data URL 直接剥离前缀
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(normalizedUrl)) {
    const base64 = stripDataUrlPrefix(normalizedUrl)
    rememberCoverBase64(state, normalizedUrl, base64)
    return base64
  }

  if (state.coverBase64Cache.has(normalizedUrl)) {
    return state.coverBase64Cache.get(normalizedUrl) || ''
  }

  try {
    const result = await awaitOperation(ctx.net.request({
      url: normalizedUrl,
      method: 'GET',
      responseType: 'arrayBuffer',
      timeoutMs: COVER_TIMEOUT_MS,
      // 允许恰好 4MiB 的响应通过，超出部分由宿主拒绝后走静默失败
      maxResponseBytes: MAX_COVER_BYTES + 1,
    }))
    // 宿主契约：request 成功返回 {url, status, statusText, headers, data} 信封，
    // arrayBuffer 响应的字节在 result.data（QByteArray → JS ArrayBuffer）；
    // 兜底直接取 result 本体，兼容裸 buffer 形态（自测 Mock / 旧宿主）
    const bytes = toBytes(result?.data ?? result)
    if (!bytes || bytes.length === 0 || bytes.length > MAX_COVER_BYTES) return ''

    const base64 = bytesToBase64(bytes)
    rememberCoverBase64(state, normalizedUrl, base64)
    return base64
  } catch {
    // 下载失败保持静默：MusicData 仍会发出（cover_base64 为空）
    return ''
  }
}

export async function getCoverBase64(state, ctx, snapshot) {
  const track = snapshot?.track || {}
  const coverUrl = normalizeCoverUrl(snapshot?.cover || track.cover, COVER_SIZE)
  if (!coverUrl) return ''

  if (state.coverBase64Cache.has(coverUrl)) {
    return state.coverBase64Cache.get(coverUrl) || ''
  }

  return fetchCoverBase64(state, ctx, coverUrl)
}
