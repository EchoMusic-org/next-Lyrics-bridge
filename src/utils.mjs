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

// Base64 字母表（RFC 4648 标准）
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// 字节转 base64：纯 JS 实现，不依赖宿主 btoa——
// Qt 6.11+ 的 Qt.btoa(string) 会先对输入做 UTF-8 转换再编码（弃用警告明确注明
// "output differs from the common Web API"，官方文档亦写明 UTF-8 conversion），
// 字节数值 ≥0x80 的二进制串（JPEG/PNG 数据必然存在）会被改写导致封面损坏；
// QML 环境无独立 btoa 全局，插件此前实际走的正是该损坏路径。Node 自测环境的
// btoa 是 Web 语义，mock 自测无法暴露此差异（2026-11-30 于 SDK 6.12.1 实测复现）
export function bytesToBase64(value) {
  const bytes = toBytes(value)
  if (!bytes || bytes.length === 0) return ''

  const groups = new Array(Math.ceil(bytes.length / 3))
  let group = 0
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : -1
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : -1
    groups[group++] = BASE64_ALPHABET[b0 >> 2]
      + BASE64_ALPHABET[((b0 & 3) << 4) | (b1 < 0 ? 0 : b1 >> 4)]
      + (b1 < 0 ? '=' : BASE64_ALPHABET[((b1 & 15) << 2) | (b2 < 0 ? 0 : b2 >> 6)])
      + (b2 < 0 ? '=' : BASE64_ALPHABET[b2 & 63])
  }
  return groups.join('')
}
