// 通用纯工具函数（无宿主依赖，Node 自测可直接复用）

export const toText = value => String(value ?? '').trim()

export const splitArtists = value => toText(value)
  .split(/\s*(?:、|,|\/|&|；|;|\|)\s*/)
  .map(item => item.trim())
  .filter(Boolean)

// 协议 seek 数据解析：优先毫秒字段，其次秒字段，统一返回毫秒
export function toSeekMs(data, msgPayload) {
  const rawPositionMs = data?.position_ms ?? data?.time_ms ?? msgPayload?.position_ms ?? msgPayload?.time_ms
  if (rawPositionMs != null) {
    const value = Number(rawPositionMs)
    return Number.isFinite(value) ? Math.max(0, value) : null
  }

  const rawSeconds = data?.position ?? data?.time ?? data?.currentTime ?? msgPayload?.position ?? msgPayload?.time ?? msgPayload?.currentTime
  if (rawSeconds != null) {
    const value = Number(rawSeconds)
    return Number.isFinite(value) ? Math.max(0, value * 1000) : null
  }

  return null
}

// 封面地址归一化：http→https、{size} 占位符替换、酷狗老域名改写
export function normalizeCoverUrl(url, size = 400) {
  const rawUrl = toText(url)
  if (!rawUrl) return ''
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(rawUrl)) return rawUrl

  let cover = rawUrl.replace(/^http:\/\//i, 'https://')
  if (cover.includes('{size}')) {
    cover = cover.split('{size}').join(String(size))
  }
  return cover.replace('c1.kgimg.com', 'imge.kugou.com')
}

export function stripDataUrlPrefix(value) {
  const text = toText(value)
  const match = text.match(/^data:[^,]+;base64,(.*)$/i)
  return match ? match[1].trim() : text
}

// 兼容 ArrayBuffer / TypedArray / 数组视图对象的字节提取
export function toBytes(value) {
  if (value == null) return null
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  if (typeof value === 'object' && value.buffer instanceof ArrayBuffer) {
    return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength || value.buffer.byteLength)
  }
  return null
}

// 字节转 base64：QML V4 与 Node 都提供 btoa（Qt.btoa 兜底），分块拼接避免栈溢出
export function bytesToBase64(value) {
  const bytes = toBytes(value)
  if (!bytes || bytes.length === 0) return ''

  const chunkSize = 0x8000
  let binary = ''
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize)
    binary += String.fromCharCode(...chunk)
  }

  const encode = typeof btoa === 'function'
    ? btoa
    : typeof Qt !== 'undefined' && typeof Qt.btoa === 'function' ? Qt.btoa : null
  if (!encode) return ''
  return encode(binary)
}
