// 基于宿主 ctx.net.webSocket 通道的 WebSocket 客户端适配层
//
// 背景：宿主插件 SDK（0.1.10 起）提供独立授权的出站 WebSocket（ctx.net.webSocket.connect），
// 握手、帧编解码、协议级 ping/pong 应答、TLS 与代理路由全部由宿主承担
// （宿主侧为 Qt QWebSocket + 专用工作线程，见 modules/EchoMusic/PluginSdk/EchoPluginWebSocketClient.cpp）。
// 本文件只保留协议层需要的浏览器风格接口（readyState/onopen/onmessage/onclose/onerror），
// 使协议层代码无需感知宿主通道细节；此前基于 ctx.net.tcp 的 RFC 6455 自实现已整体移除。
//
// 契约要点：
// - connect 成功返回 EchoPluginWebSocketConnection（readyState=1，即 OPEN）；
//   握手失败时 Operation 直接失败（NetworkError/Timeout/TlsError/CapabilityDenied 等）
// - 连接对象信号：message(data, binary)、closed(code, reason)、error(message)；
//   文本消息 data 为 JS 字符串，二进制为 ArrayBuffer（协议消息均为 JSON 文本）
// - 授权：manifest 须声明 webSocket capability；首次连接由宿主弹窗确认，
//   授权与 tcp capability 一样绑定安装与包内容，可在插件管理中撤销
// - 单消息上限默认 1MiB；宿主 f8bd6a1 起支持经 limits 参数声明
//   maxMessageBytes/maxBufferedBytes，旧宿主由本适配层探测回退（见 _open）
import { awaitOperation } from 'echo:plugin-sdk'
import { WS_HOST_DEFAULT_MESSAGE_BYTES } from './constants.mjs'

export const WS_CONNECTING = 0
export const WS_OPEN = 1
export const WS_CLOSING = 2
export const WS_CLOSED = 3

// 握手超时交由宿主 connectTimeoutMs 强制（允许范围 1..120000ms）
const HANDSHAKE_TIMEOUT_MS = 8000

// 宿主 maxMessageBytes/maxBufferedBytes 选项支持探测结果（进程级缓存）：
// null=未探测，false=旧宿主（未知选项被判 InvalidArgument，如 0.1.10）。
// 只缓存负结果：支持时每次 connect 直接带上声明即可，无需正向缓存
let limitsSupport = null

// 浏览器 WebSocket 风格的客户端
// limits（可选）：{ maxMessageBytes, maxBufferedBytes }，宿主 f8bd6a1 起支持的
// connect 选项。声明成功后生效上限即声明值（宿主仅在超出 Qt 传输能力时整条拒绝，
// 不会静默钳制）；旧宿主探测失败后自动回退默认 1MiB
export class WebSocketClient {
  constructor(ctx, url, limits = null) {
    this._ctx = ctx
    this._url = String(url || '')
    this._limits = limits || null
    // 生效单消息上限：握手成功后确定（声明值或宿主默认），供发送层做长度判定
    this.messageBytesLimit = WS_HOST_DEFAULT_MESSAGE_BYTES

    this.readyState = WS_CONNECTING
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null

    this._conn = null
    // 信号处理句柄：teardown 时统一摘除，避免已拆除的适配层继续收发
    this._handlers = null
    this._alive = true

    this._open().catch(error => this._fail(error))
  }

  get url() {
    return this._url
  }

  // 发送文本消息（协议消息均为 JSON 字符串）；交由宿主串行写出并背压约束
  send(text) {
    if (this.readyState !== WS_OPEN || !this._alive || !this._conn) return
    void awaitOperation(this._conn.sendText(String(text))).catch(error => {
      // 负载超过生效上限属于消息问题，不应拖垮连接
      if (error?.code === 'InvalidArgument') {
        try { console.warn('[wsClient] 消息超过宿主单消息上限（' + this.messageBytesLimit + ' 字节），已丢弃', error) } catch { }
        return
      }
      // 其余失败（ConnectionClosed/Backpressure 等）视为连接损坏，统一上报
      if (this._alive) this._fail(error)
    })
  }

  // 发起关闭：交由宿主执行 close 握手，closed 信号回调 onclose
  close() {
    if (this.readyState >= WS_CLOSING) return
    this.readyState = WS_CLOSING
    if (!this._conn) {
      // 尚未完成握手：标记中止，握手结束后立即释放且不触发任何回调
      this._alive = false
      return
    }
    try { this._conn.close(1000, '') } catch { }
  }

  async _open() {
    // 声明了字节上限且尚未确认宿主不支持时，先带选项探测：
    // 旧宿主对未知选项在用户授权之前即以 InvalidArgument 快速失败（无弹窗副作用），
    // 此时回退为不带选项的普通连接，生效上限按宿主默认 1MiB 对待
    let conn = null
    if (this._limits && limitsSupport !== false) {
      try {
        conn = await awaitOperation(this._ctx.net.webSocket.connect(this._url, {
          connectTimeoutMs: HANDSHAKE_TIMEOUT_MS,
          maxMessageBytes: this._limits.maxMessageBytes,
          maxBufferedBytes: this._limits.maxBufferedBytes,
        }))
        limitsSupport = true
        this.messageBytesLimit = this._limits.maxMessageBytes
      } catch (error) {
        // 非 InvalidArgument（NetworkError/Timeout/CapabilityDenied 等）与声明能力无关，
        // 直接按失败处理，不再重复尝试普通连接
        if (error?.code !== 'InvalidArgument') throw error
        limitsSupport = false
      }
    }
    if (!conn) {
      // 宿主负责握手与授权确认；capability 未声明或用户拒绝时在此失败
      conn = await awaitOperation(this._ctx.net.webSocket.connect(this._url, {
        connectTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      }))
    }
    if (!this._alive) {
      // close() 在握手期间被调用：释放刚建立的连接，不进入 OPEN 状态
      try { conn.close(1000, '') } catch { }
      return
    }
    this._conn = conn

    const onMessage = (data, binary) => this._deliver(data)
    const onError = message => this._emitError(String(message ?? ''))
    const onClosed = (code, reason) => this._teardown(Number(code) || 1000, String(reason || ''), true)
    conn.message.connect(onMessage)
    conn.error.connect(onError)
    conn.closed.connect(onClosed)
    this._handlers = { conn, onMessage, onError, onClosed }

    this.readyState = WS_OPEN
    if (typeof this.onopen === 'function') this.onopen()
  }

  _deliver(data) {
    if (!this._alive || typeof this.onmessage !== 'function') return
    try {
      this.onmessage({ data })
    } catch (error) {
      // 回调异常不应拖垮连接，交给宿主日志
      try { console.warn('[wsClient] onmessage 回调异常', error) } catch { }
    }
  }

  _emitError(message) {
    if (!this._alive || typeof this.onerror !== 'function') return
    try {
      this.onerror({ message })
    } catch { }
  }

  // 摘除宿主连接上的信号订阅（幂等）
  _detachSignals() {
    const handlers = this._handlers
    if (!handlers) return
    this._handlers = null
    try { handlers.conn.message.disconnect(handlers.onMessage) } catch { }
    try { handlers.conn.error.disconnect(handlers.onError) } catch { }
    try { handlers.conn.closed.disconnect(handlers.onClosed) } catch { }
  }

  // 拆除连接并触发 onclose（幂等）
  _teardown(code, reason, wasClean) {
    if (!this._alive) return
    this._alive = false
    this.readyState = WS_CLOSED
    this._detachSignals()
    this._conn = null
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
    this._emitError(error?.message || String(error))
    this._teardown(1006, '连接异常', false)
  }
}
