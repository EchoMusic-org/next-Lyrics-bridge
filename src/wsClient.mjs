// 基于 ctx.net.tcp 的极简 WebSocket 客户端（RFC 6455 子集）
//
// 背景：宿主插件 SDK 没有提供 WebSocket 客户端（ctx.net.request 仅 HTTP，
// ctx.webServer 只能做服务端），而本插件对接的外部歌词软件
// EchoMusic-Lyrics-WinIsland 是固定的服务端（默认 ws://127.0.0.1:17195），
// 因此这里基于原始 TCP 自行实现握手与帧编解码，保持旧协议中
// "插件=客户端 / WinIsland=服务端" 的角色不变。
//
// 实现要点：
// - 接口形态模仿浏览器 WebSocket（readyState/onopen/onmessage/onclose/onerror），
//   协议层代码可以沿用旧版的写法
// - 仅支持 ws://（协议固定为本机回环地址，无 TLS 需求；ctx.net.tcp 也不支持 TLS）
// - 客户端帧全部带掩码；单个写操作 ≤ 1MiB（宿主 TCP 限制），
//   负载超过 FRAGMENT_SIZE 时自动按 continuation 分片
// - 所有帧经同一条异步链串行写出：既保证分片顺序，也保证任意时刻
//   宿主派发队列中最多只有一个写操作（默认上限 64 个/8MiB，不会触发背压）
// - 按规范应校验 Sec-WebSocket-Accept（需要 SHA-1）；该连接仅指向本机
//   回环地址的专用服务端，为避免在 JS 里实现 SHA-1，这里省略该校验，
//   改为校验 101 状态行与 Upgrade 头
import { awaitOperation } from 'echo:plugin-sdk'
import { bytesToBase64, concatBytes, indexOfHeadEnd, toBytes, utf8Decode, utf8Encode } from './utils.mjs'

export const WS_CONNECTING = 0
export const WS_OPEN = 1
export const WS_CLOSING = 2
export const WS_CLOSED = 3

// 单帧负载阈值（低于宿主单次 1MiB 写上限，留出帧头与掩码余量）
const FRAGMENT_SIZE = 512 * 1024
const HANDSHAKE_TIMEOUT_MS = 8000

const OPCODE_CONTINUATION = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

// 解析 ws://host:port[/path]
function parseWsUrl(url) {
  const match = /^ws:\/\/([^/:?#]+)(?::(\d+))?([^#]*)/i.exec(String(url || '').trim())
  if (!match) return null
  const host = match[1]
  const port = match[2] ? Number(match[2]) : 80
  const path = match[3] || '/'
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null
  return { host, port, path }
}

// 构造客户端帧（始终带掩码，RFC 6455 第 5.3 节）
function makeFrame(opcode, payload, fin) {
  const len = payload.length
  let extendedLengthBytes = 0
  if (len > 125 && len < 65536) extendedLengthBytes = 2
  else if (len >= 65536) extendedLengthBytes = 8

  const maskAt = 2 + extendedLengthBytes
  const dataAt = maskAt + 4
  const frame = new Uint8Array(dataAt + len)

  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  if (extendedLengthBytes === 0) {
    frame[1] = 0x80 | len
  } else if (extendedLengthBytes === 2) {
    frame[1] = 0x80 | 126
    frame[2] = (len >>> 8) & 0xff
    frame[3] = len & 0xff
  } else {
    frame[1] = 0x80 | 127
    // 64 位长度：本协议负载远小于 2^53，高 32 位补零即可
    frame[2] = 0
    frame[3] = 0
    frame[4] = 0
    frame[5] = 0
    frame[6] = (len >>> 24) & 0xff
    frame[7] = (len >>> 16) & 0xff
    frame[8] = (len >>> 8) & 0xff
    frame[9] = len & 0xff
  }

  for (let i = 0; i < 4; i++) frame[maskAt + i] = Math.floor(Math.random() * 256) & 0xff
  for (let i = 0; i < len; i++) frame[dataAt + i] = payload[i] ^ frame[maskAt + (i & 3)]
  return frame
}

// 从缓冲区解析一帧；数据不足返回 null
function parseFrame(buffer) {
  if (buffer.length < 2) return null
  const fin = (buffer[0] & 0x80) !== 0
  const opcode = buffer[0] & 0x0f
  const masked = (buffer[1] & 0x80) !== 0
  let length = buffer[1] & 0x7f
  let offset = 2
  let maskKey = null

  if (length === 126) {
    if (buffer.length < offset + 2) return null
    length = (buffer[offset] << 8) | buffer[offset + 1]
    offset += 2
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null
    // 64 位长度按 JS 安全整数累读（本协议不会出现超大帧）
    length = 0
    for (let i = 0; i < 8; i++) length = length * 256 + buffer[offset + i]
    offset += 8
  }
  if (masked) {
    if (buffer.length < offset + 4) return null
    maskKey = buffer.subarray(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return null

  const payload = buffer.slice(offset, offset + length)
  if (maskKey) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]
  }
  return { fin, opcode, payload, consumed: offset + length }
}

// 浏览器 WebSocket 风格的客户端
export class WebSocketClient {
  // timerPrefix 用于握手超时定时器注册 id，主连接与 /seek 连接需传不同前缀
  constructor(ctx, url, { timerPrefix = 'bridge-ws' } = {}) {
    this._ctx = ctx
    this._url = String(url || '')
    const parsed = parseWsUrl(this._url)
    if (!parsed) throw new Error(`无效的 WebSocket 地址: ${this._url}`)

    this._host = parsed.host
    this._port = parsed.port
    this._path = parsed.path
    this._timerPrefix = timerPrefix
    this._timerId = `${timerPrefix}-handshake`

    this.readyState = WS_CONNECTING
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null

    this._conn = null
    this._buffer = new Uint8Array(0)
    this._fragOpcode = -1
    this._fragParts = []
    this._writeChain = Promise.resolve()
    this._alive = true

    this._open().catch(error => this._fail(error))
  }

  get url() {
    return this._url
  }

  // 发送文本消息（协议消息均为 JSON 字符串）；同步入队，串行写出
  send(text) {
    if (this.readyState !== WS_OPEN || !this._alive) return
    const payload = utf8Encode(String(text))
    if (payload.length <= FRAGMENT_SIZE) {
      this._queueFrame(makeFrame(OPCODE_TEXT, payload, true))
      return
    }

    // 大负载分片：首帧 TEXT，其余 CONTINUATION，尾帧 FIN
    let first = true
    for (let offset = 0; offset < payload.length; offset += FRAGMENT_SIZE) {
      const chunk = payload.subarray(offset, Math.min(offset + FRAGMENT_SIZE, payload.length))
      const isLast = offset + FRAGMENT_SIZE >= payload.length
      this._queueFrame(makeFrame(first ? OPCODE_TEXT : OPCODE_CONTINUATION, chunk, isLast))
      first = false
    }
  }

  // 发起关闭：close 帧写出后（或写出失败时）立即释放 TCP 连接；
  // 写出受宿主 writeTimeout 约束，不会无限等待
  close() {
    if (this.readyState >= WS_CLOSING) return
    this.readyState = WS_CLOSING
    const frame = makeFrame(OPCODE_CLOSE, new Uint8Array(0), true)
    const task = this._writeChain.then(() => this._writeRaw(frame))
    this._writeChain = task.then(() => { }, () => { })
    task.then(
      () => this._teardown(1000, '', true),
      () => this._teardown(1000, '', true),
    )
  }

  async _open() {
    // 握手超时保护：覆盖 TCP 连接 + 升级请求 + 响应头读取整个过程
    const deadline = this._setDeadline()
    try {
      const conn = await awaitOperation(this._ctx.net.tcp.connect({
        host: this._host,
        port: this._port,
        noDelay: true,
        keepAlive: true,
      }))
      if (!this._alive) {
        try { conn.close() } catch { }
        return
      }
      this._conn = conn

      // 发送 HTTP 升级请求
      const keyBytes = new Uint8Array(16)
      for (let i = 0; i < 16; i++) keyBytes[i] = Math.floor(Math.random() * 256) & 0xff
      const hostHeader = this._port === 80 ? this._host : `${this._host}:${this._port}`
      const request =
        `GET ${this._path} HTTP/1.1\r\n` +
        `Host: ${hostHeader}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${bytesToBase64(keyBytes)}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      await this._writeRaw(utf8Encode(request))

      // 读取握手响应头（多余字节保留在缓冲区供帧解析使用）
      const headText = await this._readHead()
      const statusLine = (headText.split('\r\n', 1)[0] || '').trim()
      if (!/\b101\b/.test(statusLine)) {
        throw new Error(`WebSocket 握手被拒绝: ${statusLine || '空响应'}`)
      }
      if (!headText.toLowerCase().includes('upgrade: websocket')) {
        throw new Error('WebSocket 握手响应缺少 Upgrade 头')
      }

      this.readyState = WS_OPEN
      if (typeof this.onopen === 'function') this.onopen()
      void this._readLoop()
    } finally {
      this._clearDeadline(deadline)
    }
  }

  async _readHead() {
    for (;;) {
      const headEnd = indexOfHeadEnd(this._buffer)
      if (headEnd >= 0) {
        const headBytes = this._buffer.slice(0, headEnd)
        this._buffer = this._buffer.slice(headEnd + 4)
        return utf8Decode(headBytes)
      }
      const chunk = await awaitOperation(this._conn.read())
      if (chunk == null) throw new Error('连接在握手完成前关闭')
      this._buffer = concatBytes(this._buffer, toBytes(chunk) || new Uint8Array(0))
    }
  }

  async _readLoop() {
    for (;;) {
      if (!this._alive) return
      let chunk
      try {
        chunk = await awaitOperation(this._conn.read())
      } catch {
        this._teardown(1006, '连接读取失败', false)
        return
      }
      if (chunk == null) {
        // EOF：未走 close 握手，按异常关闭处理
        this._teardown(1006, '服务端关闭了连接', false)
        return
      }
      this._buffer = concatBytes(this._buffer, toBytes(chunk) || new Uint8Array(0))
      if (!this._processBuffer()) return
    }
  }

  // 消费缓冲区中的完整帧；返回 false 表示连接已终止
  _processBuffer() {
    for (;;) {
      if (!this._alive) return false
      const frame = parseFrame(this._buffer)
      if (!frame) return true
      this._buffer = this._buffer.slice(frame.consumed)

      switch (frame.opcode) {
        case OPCODE_PING:
          // 收到 ping 必须回 pong（携带相同负载）
          this._queueFrame(makeFrame(OPCODE_PONG, frame.payload, true))
          break
        case OPCODE_PONG:
          break
        case OPCODE_CLOSE:
          // 回应 close 后拆除连接
          this._queueFrame(makeFrame(OPCODE_CLOSE, new Uint8Array(0), true))
          this._teardown(1000, '', true)
          return false
        case OPCODE_TEXT:
        case OPCODE_BINARY:
        case OPCODE_CONTINUATION:
          this._handleData(frame)
          break
        default:
          break
      }
    }
  }

  _handleData(frame) {
    if (frame.opcode !== OPCODE_CONTINUATION) {
      // 新消息首帧
      if (frame.fin) {
        this._deliver(frame.opcode, frame.payload)
        return
      }
      this._fragOpcode = frame.opcode
      this._fragParts = [frame.payload]
      return
    }
    // continuation：归属到进行中的分片消息
    if (this._fragOpcode < 0) return
    this._fragParts.push(frame.payload)
    if (!frame.fin) return

    const parts = this._fragParts
    this._fragParts = []
    const opcode = this._fragOpcode
    this._fragOpcode = -1

    if (parts.length === 1) {
      this._deliver(opcode, parts[0])
      return
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0)
    const payload = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
      payload.set(part, offset)
      offset += part.length
    }
    this._deliver(opcode, payload)
  }

  _deliver(opcode, payload) {
    if (!this._alive || typeof this.onmessage !== 'function') return
    try {
      if (opcode === OPCODE_TEXT) {
        this.onmessage({ data: utf8Decode(payload) })
      } else if (opcode === OPCODE_BINARY) {
        this.onmessage({ data: payload.slice().buffer })
      }
    } catch (error) {
      // 回调异常不应拖垮连接，交给宿主日志
      try { console.warn('[wsClient] onmessage 回调异常', error) } catch { }
    }
  }

  _writeRaw(bytes) {
    if (!this._alive || !this._conn) return Promise.reject(new Error('连接已关闭'))
    return awaitOperation(this._conn.write(bytes))
  }

  // 所有帧经同一条链串行写出；写失败视为连接损坏并统一上报
  _queueFrame(frame) {
    const task = this._writeChain.then(() => this._writeRaw(frame))
    task.catch(error => {
      if (this._alive) this._fail(error)
    })
    this._writeChain = task.then(() => { }, () => { })
  }

  // 握手超时定时器（ctx.setTimer 一次性）
  _setDeadline() {
    try {
      return this._ctx.setTimer(this._timerId, HANDSHAKE_TIMEOUT_MS, false, () => {
        this._fail(new Error('WebSocket 握手超时'))
      })
    } catch {
      return null
    }
  }

  _clearDeadline(lease) {
    if (!lease) return
    try { lease.dispose() } catch { }
  }

  // 拆除连接并触发 onclose（幂等）
  _teardown(code, reason, wasClean) {
    if (!this._alive) return
    this._alive = false
    this.readyState = WS_CLOSED
    const conn = this._conn
    this._conn = null
    this._fragOpcode = -1
    this._fragParts = []
    if (conn) {
      try { conn.close() } catch { }
    }
    if (typeof this.onclose === 'function') {
      try {
        this.onclose({ code, reason, wasClean: wasClean === true })
      } catch (error) {
        try { console.warn('[wsClient] onclose 回调异常', error) } catch { }
      }
    }
  }

  _fail(error) {
    if (!this._alive) return
    if (typeof this.onerror === 'function') {
      try {
        this.onerror({ message: error?.message || String(error), error })
      } catch { }
    }
    this._teardown(1006, '连接异常', false)
  }
}
