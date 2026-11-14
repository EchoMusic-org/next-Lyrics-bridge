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

// 纯 JS UTF-8 编码（V4 引擎不保证提供 TextEncoder；WS 帧负载必须 UTF-8）
export function utf8Encode(text) {
  const output = []
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    // 代理对合并为码点；孤立代理替换为 U+FFFD
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        i++
      } else {
        code = 0xfffd
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd
    }

    if (code < 0x80) {
      output.push(code)
    } else if (code < 0x800) {
      output.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      output.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      output.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return Uint8Array.from(output)
}

// 纯 JS UTF-8 解码：非法序列替换为 U+FFFD
export function utf8Decode(value) {
  const bytes = toBytes(value)
  if (!bytes || bytes.length === 0) return ''

  let output = ''
  let index = 0
  const length = bytes.length
  while (index < length) {
    const b0 = bytes[index]
    let code = 0xfffd
    let next = index + 1

    if (b0 < 0x80) {
      code = b0
    } else if (b0 >= 0xc2 && b0 <= 0xdf && index + 1 < length && (bytes[index + 1] & 0xc0) === 0x80) {
      code = ((b0 & 0x1f) << 6) | (bytes[index + 1] & 0x3f)
      next = index + 2
    } else if (b0 >= 0xe0 && b0 <= 0xef && index + 2 < length &&
      (bytes[index + 1] & 0xc0) === 0x80 && (bytes[index + 2] & 0xc0) === 0x80) {
      code = ((b0 & 0x0f) << 12) | ((bytes[index + 1] & 0x3f) << 6) | (bytes[index + 2] & 0x3f)
      next = index + 3
      // 拒绝过长编码与代理区
      if (code < 0x800 || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd
    } else if (b0 >= 0xf0 && b0 <= 0xf4 && index + 3 < length &&
      (bytes[index + 1] & 0xc0) === 0x80 && (bytes[index + 2] & 0xc0) === 0x80 &&
      (bytes[index + 3] & 0xc0) === 0x80) {
      code = ((b0 & 0x07) << 18) | ((bytes[index + 1] & 0x3f) << 12) |
        ((bytes[index + 2] & 0x3f) << 6) | (bytes[index + 3] & 0x3f)
      next = index + 4
      if (code > 0x10ffff || code < 0x10000) code = 0xfffd
    }

    if (code >= 0x10000) {
      output += String.fromCharCode(0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 0x3ff))
    } else {
      output += String.fromCharCode(code)
    }
    index = next
  }
  return output
}

export function concatBytes(a, b) {
  const result = new Uint8Array(a.length + b.length)
  result.set(a, 0)
  result.set(b, a.length)
  return result
}

// 在字节缓冲中定位 "\r\n\r\n"（握手头结束位置）
export function indexOfHeadEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i
  }
  return -1
}
