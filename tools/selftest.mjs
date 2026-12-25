// 插件自测：Node 环境下用 Mock 宿主上下文 + 真实协议桩跑通插件全流程。
//
// 覆盖场景：
//   1. WS 握手 + 连接初始化推送（set_volume / set_play_mode / MusicData / subscribe / ping）
//   2. 服务端控制回传（next / set_volume / set_play_mode / set_favorite / seek）
//   3. seek 回环抑制（服务端触发的 seek 不回推）
//   4. 切歌差分 + 队列方向判断（next / prev）+ 新 MusicData
//   5. 同曲目歌词文档更新 → MusicData 重发
//   5b. 岛端 request_track_lyrics 命令兼容（触发 MusicData 重发）
//   5c. 应用侧收藏/音量/播放模式变化 → 属性信号差分上报（不再依赖已移除的 ctx.onPlayerChanged）
//   5d. 声明大单消息上限后，大封面 MusicData 不降级整包送达
//   5e. 高潮标记：读取宿主 player.climax 模型并在 climaxchange 后补发 MusicData（多段取最早、单点、晚到通知丢弃、时长晚到）
//   6. /seek 高频同步连接开启/更新/关闭
//   7. 断线自动重连 + 设置保存重连
//   8. deactivate 禁用通知
//
// 用法：node tools/selftest.mjs
import { register } from 'node:module'

register('./sdk-shim-hook.mjs', import.meta.url)

// —— 测试基础设施 ——
// JPEG 文件头字节（SOI + APP0 标记前缀）：base64 期望值为 /9j/4AAQ，
// 用于回归 bytesToBase64 对非 ASCII 字节的精确编码
const JPEG_HEADER_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])

const failures = []
let checks = 0

function check(name, condition, detail) {
  checks++
  if (condition) {
    console.log(`  ✓ ${name}`)
  } else {
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
    failures.push(name)
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(description, timeoutMs, poll) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = poll()
    if (result) return result
    if (Date.now() > deadline) throw new Error(`等待超时: ${description}（${timeoutMs}ms）`)
    await sleep(25)
  }
}

// —— EchoPluginOperation 的 Mock（与宿主语义一致：state 2=完成 3=失败） ——
function immediateOp(result) {
  return {
    state: 2,
    result,
    errorCode: '',
    errorMessage: '',
    completed: { connect(fn) { fn() }, disconnect() { } },
  }
}

class DeferredOp {
  constructor() {
    this.state = 0
    this.result = null
    this.errorCode = ''
    this.errorMessage = ''
    this._listeners = []
    this.completed = {
      connect: fn => this._listeners.push(fn),
      disconnect: fn => { this._listeners = this._listeners.filter(x => x !== fn) },
    }
  }

  resolve(value) {
    this.state = 2
    this.result = value
    this._fire()
  }

  reject(code, message) {
    this.state = 3
    this.errorCode = code
    this.errorMessage = message
    this._fire()
  }

  _fire() {
    for (const listener of [...this._listeners]) listener()
  }
}

function fakeLease() {
  return { dispose() { } }
}

// 与 QJSEngine 暴露的 QObject 信号一致的 Mock：connect/disconnect 按引用管理，可主动发射
function createMockSignal() {
  const listeners = new Set()
  return {
    signal: {
      connect: fn => { listeners.add(fn) },
      disconnect: fn => { listeners.delete(fn) },
    },
    emit: () => { for (const fn of [...listeners]) fn() },
    listenerCount: () => listeners.size,
  }
}

// —— ctx.net.webSocket 的 Mock：包装 Node 内置 WebSocket，语义与宿主一致 ——
// 宿主连接对象契约：readyState（1=open 2=closing 3=closed）、message/closed/error 信号
// （文本为字符串、二进制为 ArrayBuffer）、sendText/close 方法；握手失败时
// connect Operation 直接失败。协议级 ping/pong 由宿主 QWebSocket 自动应答，Mock 同样无需处理。
// 宿主 connect 选项白名单（EchoPluginWebSocketClient.cpp，f8bd6a1 起含字节上限两项）
const CONNECT_OPTION_KEYS = new Set([
  'headers',
  'protocols',
  'connectTimeoutMs',
  'maxMessageBytes',
  'maxBufferedBytes',
])
const WS_HOST_DEFAULT_MESSAGE_BYTES = 1024 * 1024
const WS_HOST_DEFAULT_BUFFERED_BYTES = 4 * 1024 * 1024

class WebSocketMockConnection {
  constructor(ws, limits) {
    this._ws = ws
    // 生效上限与宿主一致：声明成功即声明值（宿主仅在超出 Qt 传输能力时整条拒绝，
    // 不会静默钳制）；未声明时为宿主默认。缓冲只是背压闸门，Mock 不模拟排队累计
    this.messageBytesLimit = limits.messageBytes
    this.bufferedBytesLimit = limits.bufferedBytes
    this.readyState = 1
    this._listeners = { message: [], error: [], closed: [] }
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('message', event => {
      this._emit('message', event.data, typeof event.data !== 'string')
    })
    ws.addEventListener('error', () => {
      // 宿主在连接打开后遇到传输错误会先发 error 再发 closed
      this._emit('error', 'WebSocket 连接错误')
    })
    ws.addEventListener('close', event => {
      this.readyState = 3
      this._emit('closed', event.code ?? 1006, event.reason ?? '')
    })
  }

  _emit(kind, ...args) {
    for (const listener of [...this._listeners[kind]]) {
      try { listener(...args) } catch (error) { console.error('[mock] 信号回调异常', error) }
    }
  }

  // 与宿主 QObject 信号一致的订阅接口
  _signal(kind) {
    return {
      connect: fn => this._listeners[kind].push(fn),
      disconnect: fn => { this._listeners[kind] = this._listeners[kind].filter(x => x !== fn) },
    }
  }

  get message() { return this._signal('message') }
  get error() { return this._signal('error') }
  get closed() { return this._signal('closed') }

  sendText(text) {
    const op = new DeferredOp()
    if (this.readyState !== 1 || this._ws.readyState !== 1) {
      op.reject('ConnectionClosed', 'WebSocket is not open')
      return op
    }
    // 宿主按 UTF-8 字节计量文本（EchoPluginWebSocketClient send），超限整条 InvalidArgument 拒绝
    const bytes = Buffer.byteLength(String(text), 'utf8')
    if (bytes > this.messageBytesLimit) {
      op.reject('InvalidArgument', 'WebSocket payload exceeds its byte limit')
      return op
    }
    try {
      this._ws.send(String(text))
      op.resolve(bytes)
    } catch (error) {
      op.reject('NetworkError', String(error))
    }
    return op
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return
    this.readyState = 2
    try { this._ws.close(Number(code) || 1000, String(reason || '')) } catch { }
  }
}

// —— Mock 宿主上下文 ——
function createMockContext(options) {
  const ioData = { ...options.io }
  const calls = options.calls
  const commands = options.commands
  const fixture = options.fixture
  const timers = options.timers
  const disposers = options.disposers

  const buildSnapshot = () => ({
    track: { ...fixture.track },
    title: fixture.track.title,
    artist: fixture.track.artist,
    cover: fixture.cover,
    positionMs: fixture.positionMs,
    durationMs: fixture.durationMs,
    playing: fixture.playing,
    favorite: fixture.favorite,
    volume: fixture.volume,
    playMode: fixture.playMode,
  })

  const buildLyricPayload = () => ({
    revision: String(fixture.trackRevision),
    count: fixture.lyricLines.length,
    lines: fixture.lyricLines,
  })

  const eventHandlers = {}
  const playerSignals = {
    favoriteChanged: createMockSignal(),
    volumeChanged: createMockSignal(),
    playModeChanged: createMockSignal(),
    durationMsChanged: createMockSignal(),
  }
  let lyricWatcher = null

  const ctx = {
    id: 'next-lyrics-bridge',
    io: {
      readValue: key => immediateOp(ioData[key]),
      writeValue: (key, value) => {
        ioData[key] = value
        return immediateOp(null)
      },
    },
    setTimer: (id, ms, repeat, callback) => {
      const handle = { timer: null, disposed: false }
      const fire = () => {
        if (!handle.disposed) callback()
      }
      handle.timer = repeat ? setInterval(fire, ms) : setTimeout(fire, ms)
      timers.push(handle)
      return {
        dispose() {
          if (handle.disposed) return
          handle.disposed = true
          if (repeat) clearInterval(handle.timer)
          else clearTimeout(handle.timer)
        },
      }
    },
    net: {
      // 封面下载 Mock：忠实宿主契约——arrayBuffer 响应返回 {url,status,statusText,headers,data}
      // 信封（EchoPluginNetwork.cpp），字节在 data 字段；fixture.coverBytes 可注入大封面。
      // 默认字节用 JPEG 文件头（全为 ≥0x80 的非 ASCII 字节）：回归 Qt.btoa(string) 的
      // UTF-8 改写缺陷——ASCII 字节测不出该损坏路径（2026-11-30 根因）
      request: () => {
        const bytes = fixture.coverBytes || JPEG_HEADER_BYTES
        const buffer = new ArrayBuffer(bytes.length)
        new Uint8Array(buffer).set(bytes)
        return immediateOp({
          url: fixture.track.cover,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'image/jpeg' },
          data: buffer,
        })
      },
      // 出站 WebSocket Mock：与宿主一致，connectTimeoutMs 内未完成握手视为超时；
      // 选项白名单与字节上限校验忠实 EchoPluginWebSocketClient/PluginWebSocketLimits
      // （未知选项在授权前 InvalidArgument 快速失败）
      webSocket: {
        connect: (url, options = {}) => {
          const op = new DeferredOp()
          for (const key of Object.keys(options)) {
            if (!CONNECT_OPTION_KEYS.has(key)) {
              op.reject('InvalidArgument', 'Invalid outbound WebSocket options')
              return op
            }
          }
          let messageBytes = WS_HOST_DEFAULT_MESSAGE_BYTES
          if (options.maxMessageBytes !== undefined) {
            const value = Number(options.maxMessageBytes)
            if (!Number.isSafeInteger(value) || value < 1) {
              op.reject('InvalidArgument', 'maxMessageBytes must be a positive safe integer')
              return op
            }
            messageBytes = value
          }
          let bufferedBytes = Math.max(WS_HOST_DEFAULT_BUFFERED_BYTES, messageBytes)
          if (options.maxBufferedBytes !== undefined) {
            const value = Number(options.maxBufferedBytes)
            if (!Number.isSafeInteger(value) || value < 1 || value < messageBytes) {
              op.reject('InvalidArgument', 'maxBufferedBytes must hold at least one message')
              return op
            }
            bufferedBytes = value
          }
          let ws
          try {
            ws = new WebSocket(String(url))
          } catch (error) {
            op.reject('InvalidArgument', String(error))
            return op
          }
          const timeout = setTimeout(() => {
            if (op.state === 0) {
              try { ws.close() } catch { }
              op.reject('Timeout', 'WebSocket operation timed out')
            }
          }, options.connectTimeoutMs || 10000)
          ws.addEventListener('open', () => {
            clearTimeout(timeout)
            if (op.state === 0) op.resolve(new WebSocketMockConnection(ws, { messageBytes, bufferedBytes }))
            else { try { ws.close() } catch { } }
          })
          ws.addEventListener('error', () => {
            clearTimeout(timeout)
            if (op.state === 0) op.reject('NetworkError', 'WebSocket handshake failed')
          })
          return op
        },
      },
    },
    process: {
      launch: () => {
        const op = new DeferredOp()
        setTimeout(() => op.reject('Canceled', '自测环境不启动辅助进程'), 0)
        return op
      },
      terminate: () => immediateOp(null),
    },
    // 宿主的 kugou 业务接口入口：保留用于断言新实现不再发起 songClimax 查询
    kugou: {
      request: (method, args) => {
        calls.push({ type: 'kugou', method, args: { ...args } })
        return immediateOp([])
      },
    },
    toast: {
      info: () => immediateOp(null),
      success: () => immediateOp(null),
      warning: () => immediateOp(null),
      danger: () => immediateOp(null),
    },
    ui: {
      registerSettings: () => fakeLease(),
    },
    registerCommand: (id, callback) => {
      commands.set(id, callback)
      return fakeLease()
    },
    onDispose: callback => {
      disposers.push(callback)
      return fakeLease()
    },
    // 注意：宿主已移除 ctx.onPlayerChanged，Mock 故意不提供该方法以拦截回归
    lyrics: {
      onSnapshot: (id, callback, immediate) => {
        lyricWatcher = callback
        if (immediate !== false) queueMicrotask(() => callback(buildLyricPayload()))
        return fakeLease()
      },
    },
    player: {
      favoriteChanged: playerSignals.favoriteChanged.signal,
      volumeChanged: playerSignals.volumeChanged.signal,
      playModeChanged: playerSignals.playModeChanged.signal,
      durationMsChanged: playerSignals.durationMsChanged.signal,
      get snapshot() {
        return buildSnapshot()
      },
      on: (id, event, callback) => {
        eventHandlers[event] = callback
        return fakeLease()
      },
      play: () => { calls.push({ type: 'play' }); return immediateOp(null) },
      pause: () => { calls.push({ type: 'pause' }); return immediateOp(null) },
      toggle: () => { calls.push({ type: 'toggle' }); return immediateOp(null) },
      next: () => { calls.push({ type: 'next' }); return immediateOp(null) },
      previous: () => { calls.push({ type: 'previous' }); return immediateOp(null) },
      seek: ms => { calls.push({ type: 'seek', ms }); return immediateOp(null) },
      setVolume: value => { calls.push({ type: 'setVolume', value }); return immediateOp(null) },
      control: (action, args) => {
        calls.push({ type: 'control', action, args: { ...args } })
        // 收藏翻转模拟宿主行为
        if (action === 'favorite') fixture.favorite = !fixture.favorite
        return immediateOp(null)
      },
      queue: {
        row: index => options.queueRows[index] || {},
      },
      climax: {
        // 宿主 PlaybackClimaxModel：时长未知时 count 为 0；row 越界返回空对象
        get count() {
          return fixture.durationMs > 0 ? fixture.climaxRows.length : 0
        },
        row: index => (fixture.durationMs > 0 ? fixture.climaxRows[index] : undefined) || {},
      },
    },
    // —— 测试驱动接口 ——
    __test: {
      firePlayerEvent: event => {
        const handler = eventHandlers[event]
        if (handler) handler(buildSnapshot())
      },
      firePlayerSignal: name => {
        playerSignals[name]?.emit()
      },
      signalListenerCount: () => Object.values(playerSignals).reduce((sum, item) => sum + item.listenerCount(), 0),
      fireLyric: () => {
        if (lyricWatcher) lyricWatcher(buildLyricPayload())
      },
      setLyricLines: lines => {
        fixture.lyricLines = lines
      },
    },
  }

  return ctx
}

// —— 测试夹具 ——
function createFixture() {
  return {
    track: {
      id: '123',
      hash: 'abc123hash',
      songId: '999',
      title: '歌名A',
      artist: '歌手A、歌手B',
      album: '专辑A',
      cover: 'https://example.test/cover.jpg',
    },
    cover: 'https://example.test/cover.jpg',
    positionMs: 5000,
    durationMs: 240000,
    playing: true,
    favorite: false,
    volume: 75, // 宿主音量直传，连接时同时上报 volume_max 150
    playMode: 0, // ListLoop → 'list'
    // 封面下载 Mock 字节（null = 3 字节 "IMG"）；大封面场景注入超限字节
    coverBytes: null,
    // 宿主 player.climax 模型的行数据（0-1 比例，start/end）；durationMs 为 0 时模型为空
    climaxRows: [],
    trackRevision: 1,
    lyricLines: [
      {
        lineText: '第一行歌词',
        startMs: 1000,
        durationMs: 2000,
        words: [
          { text: '第一', start_ms: 1000, duration_ms: 1000 },
          { text: '行', start_ms: 2000, duration_ms: 600 },
          { text: '歌词', start_ms: 2600, duration_ms: 400 },
        ],
        translation: 'line one',
        romanization: 'di yi hang ci',
      },
      { lineText: '第二行歌词', startMs: 4000, durationMs: 3000, translation: 'line two' },
    ],
  }
}

// —— 主流程 ——
async function main() {
  const { StubWinIsland } = await import('./stub-server.mjs')
  // BRIDGE_ENTRY 环境变量可指定被测入口（默认源码；设为 ../dist/main.mjs 可测真实 bundle）
  const bridge = await import(process.env.BRIDGE_ENTRY || '../src/main.mjs')

  const stub = new StubWinIsland({ log: () => { } })
  const port = await stub.listen(0)
  console.log(`[selftest] 协议桩端口: ${port}`)

  const fixture = createFixture()
  const calls = []
  const commands = new Map()
  const timers = []
  const disposers = []
  const queueRows = [{ resourceId: '123/abc123hash' }, { resourceId: '456/def456hash' }, { resourceId: '789/ghi789hash' }]

  const ctx = createMockContext({
    io: { serverUrl: `ws://127.0.0.1:${port}` },
    calls,
    commands,
    fixture,
    timers,
    disposers,
    queueRows,
  })

  const firstMainSince = stub.mainConnections.length
  console.log('\n[场景 1] 激活插件并验证连接初始化推送')
  await bridge.activate(ctx)
  check('激活后连接 4 个播放器属性信号（收藏/音量/播放模式/时长）', ctx.__test.signalListenerCount() === 4, `实际 ${ctx.__test.signalListenerCount()} 个`)

  const mainConn = await stub.waitMainConnection(5000, firstMainSince)
  check('主连接已建立', Boolean(mainConn))

  const receivedVolume = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_volume"'),
    5000,
  )
  const volumeMessage = JSON.parse(receivedVolume.entry.message)
  check('连接后推送当前音量与本端上限（75 直传，volume_max=150）', volumeMessage.payload.data.volume === 75 && volumeMessage.payload.data.volume_max === 150, JSON.stringify(volumeMessage.payload.data))

  const receivedPlayMode = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_play_mode"'),
    5000,
  )
  const playModeMessage = JSON.parse(receivedPlayMode.entry.message)
  check('连接后推送当前播放模式（ListLoop→list）', playModeMessage.payload.data.mode === 'list', JSON.stringify(playModeMessage.payload.data))

  const receivedHandshakeFavorite = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_favorite"'),
    5000,
  )
  const handshakeFavorite = JSON.parse(receivedHandshakeFavorite.entry.message)
  check('连接后推送当前收藏状态（false）', handshakeFavorite.payload.data.is_favorite === false, JSON.stringify(handshakeFavorite.payload.data))

  const receivedMusicData = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"'),
    8000,
  )
  const musicData = JSON.parse(receivedMusicData.entry.message)
  check('MusicData.id 为曲目 id', musicData.payload.Metadata.id === '123', musicData.payload.Metadata.id)
  check('MusicData 标题/歌手', musicData.payload.Metadata.title === '歌名A' && JSON.stringify(musicData.payload.Metadata.artists) === JSON.stringify(['歌手A', '歌手B']))
  // JPEG 头（FF D8 FF E0 00 10）→ /9j/4AAQ：字节 ≥0x80 若被宿主 Qt.btoa(string) 的
  // UTF-8 转换改写，该值将不匹配（岛端魔数校验失败清空封面的根因回归断言）
  check('MusicData 封面 base64（Mock 下载，非 ASCII 字节精确编码）', musicData.payload.Metadata.cover_base64 === '/9j/4AAQ', musicData.payload.Metadata.cover_base64)
  check('MusicData 歌词行数', musicData.payload.lyrics.length === 2, String(musicData.payload.lyrics.length))
  check('歌词行含逐字 characters', Array.isArray(musicData.payload.lyrics[0].characters) && musicData.payload.lyrics[0].characters.length === 3)
  check('逐字时间为绝对毫秒 {s,e,t}', musicData.payload.lyrics[0].characters[0].s === 1000 && musicData.payload.lyrics[0].characters[0].e === 2000 && musicData.payload.lyrics[0].characters[0].t === '第一')
  check('歌词行含翻译/音译', musicData.payload.lyrics[0].translated === 'line one' && musicData.payload.lyrics[0].romanized === 'di yi hang ci')

  const receivedSubscribe = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"subscribe"'),
    5000,
  )
  const subscribeMessage = JSON.parse(receivedSubscribe.entry.message)
  check('订阅事件列表', JSON.stringify(subscribeMessage.payload.events) === JSON.stringify(['control', 'state', 'media']))

  console.log('\n[场景 2] 服务端控制回传')
  mainConn.sendCommand('next')
  await waitFor('player.next 被调用', 3000, () => calls.find(call => call.type === 'next'))
  check('next → player.next()', true)

  mainConn.sendCommand('pause')
  await waitFor('player.pause 被调用', 3000, () => calls.find(call => call.type === 'pause'))
  check('pause → player.pause()', true)

  mainConn.sendCommand('prev')
  await waitFor('player.previous 被调用', 3000, () => calls.find(call => call.type === 'previous'))
  check('prev → player.previous()', true)

  mainConn.sendCommand('set_volume', { volume: 80 })
  await waitFor('player.setVolume 被调用', 3000, () => calls.find(call => call.type === 'setVolume'))
  const volumeCall = calls.find(call => call.type === 'setVolume')
  check('set_volume 80 → setVolume(80)（真实值直传）', volumeCall.value === 80, String(volumeCall.value))

  mainConn.sendCommand('set_play_mode', { mode: 'random' })
  await waitFor("control('mode') 被调用", 3000, () => calls.find(call => call.type === 'control' && call.action === 'mode'))
  const modeCall = calls.find(call => call.type === 'control' && call.action === 'mode')
  check("set_play_mode random → control('mode', {value: 2})", modeCall.args.value === 2, JSON.stringify(modeCall.args))

  const sinceFavoriteConfirm = stub.received.length
  mainConn.sendCommand('set_favorite', { is_favorite: true, id: '123' })
  await waitFor("control('favorite') 被调用", 3000, () => calls.find(call => call.type === 'control' && call.action === 'favorite'))
  // since 跳过握手期的 set_favorite 帧，只匹配本次命令触发的确认回发
  const favoriteConfirm = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_favorite"'),
    5000,
    sinceFavoriteConfirm,
  )
  const favoriteMessage = JSON.parse(favoriteConfirm.entry.message)
  check('收藏翻转后回发 set_favorite is_favorite=true', favoriteMessage.payload.data.is_favorite === true, favoriteMessage.payload.data)

  console.log('\n[场景 3] seek 回环抑制')
  mainConn.sendCommand('seek', { position_ms: 60000 })
  await waitFor('player.seek 被调用', 3000, () => calls.find(call => call.type === 'seek'))
  const seekCall = calls.find(call => call.type === 'seek')
  check('seek position_ms=60000 → player.seek(60000)', seekCall.ms === 60000, String(seekCall.ms))

  // 服务端 seek 标记窗口内：进度大幅跳变不应回推 seek
  fixture.positionMs = 60000
  ctx.__test.firePlayerEvent('clock')
  await sleep(300)
  const echoCount = stub.received.filter(entry => entry.kind === 'main' && entry.message.includes('"action":"seek"')).length
  check('服务端触发的 seek 在标记窗口内不回推', echoCount === 0, `收到 ${echoCount} 条 seek`)

  // 标记窗口过后：非自然 seek 检测生效
  await sleep(1600)
  fixture.positionMs = 80000
  ctx.__test.firePlayerEvent('clock')
  const userSeek = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"action":"seek"'),
    5000,
  )
  const userSeekMessage = JSON.parse(userSeek.entry.message)
  check('非自然 seek 回推（80000）', userSeekMessage.payload.data.position_ms === 80000, userSeekMessage.payload.data)

  console.log('\n[场景 4] 切歌差分与队列方向')
  fixture.track = { id: '456', hash: 'def456hash', songId: '888', title: '歌名B', artist: '歌手C', cover: 'https://example.test/cover-b.jpg' }
  fixture.trackRevision = 2
  fixture.positionMs = 100
  ctx.__test.firePlayerEvent('trackchange')
  const directionMessage = await stub.waitMessage(
    entry => entry.kind === 'main' && (entry.message.includes('"action":"next"') || entry.message.includes('"action":"prev"')),
    5000,
  )
  check('队列索引递增 → next', directionMessage.entry.message.includes('"action":"next"'))

  const musicDataB = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('歌名B'),
    8000,
  )
  check('切歌后推送新 MusicData（歌名B）', musicDataB.entry.message.includes('"id":"456"'))

  // 反向切歌：B → A（索引 1 → 0）
  fixture.track = { id: '123', hash: 'abc123hash', songId: '999', title: '歌名A', artist: '歌手A、歌手B', cover: 'https://example.test/cover.jpg' }
  ctx.__test.firePlayerEvent('trackchange')
  const prevMessage = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"action":"prev"'),
    5000,
  )
  check('队列索引递减 → prev', prevMessage.entry.message.includes('"action":"prev"'))

  console.log('\n[场景 5] 同曲目歌词文档更新')
  ctx.__test.setLyricLines([
    { lineText: '新歌词行', startMs: 0, durationMs: 1000, words: [{ text: '新', start_ms: 0, duration_ms: 1000 }] },
  ])
  ctx.__test.fireLyric()
  const musicDataUpdated = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('新歌词行'),
    8000,
  )
  check('歌词变更触发 MusicData 重发', Boolean(musicDataUpdated))

  console.log('\n[场景 5b] 岛端 request_track_lyrics 命令兼容')
  const sinceTrackLyrics = stub.received.length
  mainConn.sendCommand('request_track_lyrics')
  const trackLyricsResend = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"'),
    5000,
    sinceTrackLyrics,
  )
  check('request_track_lyrics 触发 MusicData 重发', Boolean(trackLyricsResend))

  console.log('\n[场景 5c] 应用侧收藏变化上报')
  // 场景 2 已把 fixture.favorite 翻为 true 且基线已同步；这里从应用侧翻回 false
  const sinceFavWatch = stub.received.length
  fixture.favorite = false
  ctx.__test.firePlayerSignal('favoriteChanged')
  const favWatch = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_favorite"') && entry.message.includes('"is_favorite":false'),
    5000,
    sinceFavWatch,
  )
  check('应用内取消收藏上报 set_favorite(false)', Boolean(favWatch))

  console.log('\n[场景 5c+] 音量 / 播放模式属性信号变化上报')
  fixture.volume = 90
  const sinceVolumeWatch = stub.received.length
  ctx.__test.firePlayerSignal('volumeChanged')
  const volWatch = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_volume"') && entry.message.includes('"volume":90'),
    5000,
    sinceVolumeWatch,
  )
  check('应用内音量变化经 volumeChanged 上报 set_volume(90)', Boolean(volWatch))
  fixture.volume = 75

  fixture.playMode = 2 // Shuffle → 'random'
  const sinceModeWatch = stub.received.length
  ctx.__test.firePlayerSignal('playModeChanged')
  const modeWatch = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_play_mode"') && entry.message.includes('"mode":"random"'),
    5000,
    sinceModeWatch,
  )
  check('应用内播放模式变化经 playModeChanged 上报 set_play_mode(random)', Boolean(modeWatch))
  fixture.playMode = 0

  console.log('\n[场景 5d] 声明大单消息上限后大封面整包送达（不降级）')
  // 780KB 原始字节 → base64 ≈ 1.02MiB：旧宿主 1MiB 硬限下必然降级；
  // 主连接声明 8MiB 上限后应整包送达，封面与逐字歌词同时到位（issue #66 适配）
  fixture.coverBytes = new Uint8Array(780 * 1024).fill(89)
  fixture.track = { id: '777', hash: 'hhh777', songId: '777', title: '大封面歌', artist: '歌手X', cover: 'https://example.test/big.jpg' }
  fixture.cover = 'https://example.test/big.jpg'
  ctx.__test.firePlayerEvent('trackchange')
  const fullSince = stub.received.length
  const fullPush = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('大封面歌'),
    8000,
    fullSince,
  )
  const fullData = JSON.parse(fullPush.entry.message)
  check('大封面 MusicData 整包送达（含封面）', fullData.payload.Metadata.cover_base64.length > 0 && fullData.payload.Metadata.title === '大封面歌', JSON.stringify(fullData.payload.Metadata).slice(0, 120))
  check('整包歌词仍在', fullData.payload.lyrics.length === 1, String(fullData.payload.lyrics.length))
  fixture.coverBytes = null
  fixture.cover = 'https://example.test/cover.jpg'

  console.log('\n[场景 5e] 高潮标记：读取宿主 player.climax 模型并在 climaxchange 后补发 MusicData')
  const climaxTrack = (id, hash, title) => ({ id, hash, songId: id, title, artist: '歌手Y', cover: 'https://example.test/cover.jpg' })
  const markerPushes = since => stub.received.slice(since).filter(entry => entry.kind === 'main' && entry.message.includes('"Marker"')).length
  const legacyClimaxCalls = () => calls.filter(call => call.type === 'kugou' && call.method === 'songClimax')

  // A：切歌时宿主模型尚未就绪，先发的 MusicData 不带 Marker；climaxchange 后补发（多段取最早一段）
  fixture.durationMs = 240000
  fixture.climaxRows = []
  fixture.track = climaxTrack('900', 'a'.repeat(32), '高潮歌A')
  ctx.__test.firePlayerEvent('trackchange')
  const climaxPendingPush = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('高潮歌A'),
    5000,
  )
  check('模型未就绪时先发的 MusicData 不带 Marker', !JSON.parse(climaxPendingPush.entry.message).payload.Metadata.Marker, climaxPendingPush.entry.message.slice(0, 160))

  fixture.climaxRows = [
    { start: 60000 / 240000, end: 120000 / 240000 },
    { start: 180000 / 240000, end: 200000 / 240000 },
  ]
  let climaxSince = stub.received.length
  ctx.__test.firePlayerEvent('climaxchange')
  const climaxPush = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"Marker"'),
    5000,
    climaxSince,
  )
  const climaxData = JSON.parse(climaxPush.entry.message)
  check('模型就绪后补发带 Marker 的 MusicData（多段取最早一段）', climaxData.payload.Metadata.title === '高潮歌A' && JSON.stringify(climaxData.payload.Metadata.Marker) === JSON.stringify({ position_start: 60000, position_end: 120000 }), climaxPush.entry.message.slice(0, 200))
  check('高潮标记读取不发起 kugou.songClimax 查询', legacyClimaxCalls().length === 0, `共 ${legacyClimaxCalls().length} 次查询`)

  // 重复通知但模型内容未变：标记键相同，不重复补发
  climaxSince = stub.received.length
  ctx.__test.firePlayerEvent('climaxchange')
  await sleep(150)
  check('标记未变化时重复 climaxchange 不重复补发', markerPushes(climaxSince) === 0, `收到 ${markerPushes(climaxSince)} 条带 Marker 的推送`)

  // B → C：模型始终对应当前曲目，上一首的晚到通知读取的是 C 的空模型，不能贴到 C 上
  fixture.climaxRows = []
  fixture.track = climaxTrack('901', 'b'.repeat(32), '高潮歌B')
  ctx.__test.firePlayerEvent('trackchange')
  await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('高潮歌B'),
    5000,
  )
  fixture.track = climaxTrack('902', 'c'.repeat(32), '高潮歌C')
  ctx.__test.firePlayerEvent('trackchange')
  await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('高潮歌C'),
    5000,
  )
  climaxSince = stub.received.length
  ctx.__test.firePlayerEvent('climaxchange')
  await sleep(150)
  check('上一首的晚到高潮通知不会贴到当前曲目', markerPushes(climaxSince) === 0, `收到 ${markerPushes(climaxSince)} 条带 Marker 的推送`)

  // C：start === end → 单点标记
  fixture.climaxRows = [{ start: 30000 / 240000, end: 30000 / 240000 }]
  ctx.__test.firePlayerEvent('climaxchange')
  const climaxSinglePush = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"Marker"'),
    5000,
    climaxSince,
  )
  const climaxSingleData = JSON.parse(climaxSinglePush.entry.message)
  check('start 与 end 相等时下发单点 Marker', climaxSingleData.payload.Metadata.title === '高潮歌C' && JSON.stringify(climaxSingleData.payload.Metadata.Marker) === JSON.stringify({ position_start: 30000 }), climaxSinglePush.entry.message.slice(0, 200))

  // 时长晚于模型就绪（宿主 duration=0 时模型 count 为 0）：时长变化后重新换算再补发。
  // 时长就绪会经两条路径到达：宿主 durationMsChanged 信号与播放器时钟事件
  const lateClimax = async (id, hashChar, title, makeDurationKnown) => {
    fixture.durationMs = 0
    fixture.climaxRows = [{ start: 60000 / 240000, end: 120000 / 240000 }]
    fixture.track = climaxTrack(id, hashChar.repeat(32), title)
    ctx.__test.firePlayerEvent('trackchange')
    await stub.waitMessage(
      entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes(title),
      5000,
    )
    const since = stub.received.length
    await sleep(150)
    check(`${title}：曲目时长未知时不补发 Marker`, markerPushes(since) === 0, `收到 ${markerPushes(since)} 条带 Marker 的推送`)

    fixture.durationMs = 240000
    makeDurationKnown()
    const push = await stub.waitMessage(
      entry => entry.kind === 'main' && entry.message.includes('"Marker"'),
      5000,
      since,
    )
    const data = JSON.parse(push.entry.message)
    check(`${title}：时长就绪后按最新时长换算并补发`, data.payload.Metadata.title === title && JSON.stringify(data.payload.Metadata.Marker) === JSON.stringify({ position_start: 60000, position_end: 120000 }), push.entry.message.slice(0, 200))
  }
  await lateClimax('904', 'd', '高潮歌D', () => ctx.__test.firePlayerSignal('durationMsChanged'))
  await lateClimax('905', 'e', '高潮歌E', () => {
    fixture.positionMs += 200
    ctx.__test.firePlayerEvent('clock')
  })

  console.log('\n[场景 6] /seek 高频进度同步')
  mainConn.sendCommand('start_seek_sync', { interval: 50 })
  const seekConn = await stub.waitSeekConnection(5000)
  check('/seek 第二连接已建立', Boolean(seekConn))
  const seekFrame = await stub.waitMessage(entry => entry.kind === 'seek' && entry.message.includes('position_ms'), 3000)
  const seekFrameData = JSON.parse(seekFrame.entry.message)
  check('seek 帧含 position_ms / is_playing', 'position_ms' in seekFrameData && seekFrameData.is_playing === true, seekFrame.entry.message)

  await sleep(150)
  const seekFrameCount = stub.received.filter(entry => entry.kind === 'seek' && entry.message.includes('position_ms')).length
  check('按 50ms 间隔持续推送', seekFrameCount >= 3, `推送 ${seekFrameCount} 帧`)

  mainConn.sendCommand('update_seek_sync', { interval: 200 })
  await sleep(500)
  seekConn.sendCommand('get_playback_state')

  mainConn.sendCommand('stop_seek_sync')
  await waitFor('/seek 连接已关闭', 3000, () => seekConn.closed)
  check('stop_seek_sync 后连接关闭', seekConn.closed)

  console.log('\n[场景 7] get_playback_state / software_info / 设置命令')
  const sinceSoftware = stub.received.length
  mainConn.sendCommand('get_software_info')
  const softwareMessage = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"software_info"') && entry.at >= stub.received[Math.max(0, sinceSoftware - 1)].at,
    5000,
  )
  const softwareData = JSON.parse(softwareMessage.entry.message)
  check('software_info 回复插件信息', softwareData.payload.data.name === '灵动岛歌词', softwareData.payload.data)

  mainConn.sendCommand('get_playback_state')
  const positionMessage = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"action":"position"'),
    5000,
  )
  const positionData = JSON.parse(positionMessage.entry.message)
  // 切歌后基线重置为 100ms，插值进度应大于 100 且持续增长
  check('position 回复含插值进度', positionData.payload.data.position_ms > 100, positionData.payload.data)
  check('position 回复含时长与播放状态', positionData.payload.data.duration_ms === 240000 && positionData.payload.data.is_playing === true)
  // is_advancing：缓冲 / 引擎 seek 期间位置停住时，岛端应暂停外推
  check('position 回复含推进标记', positionData.payload.data.is_advancing === true, positionData.payload.data)

  // 位置与上一次采样相同 → 判定为未推进
  ctx.__test.firePlayerEvent('clock')
  const sinceAdvancingStop = stub.received.length
  mainConn.sendCommand('get_playback_state')
  const advancingStop = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"action":"position"'),
    5000,
    sinceAdvancingStop,
  )
  check('位置停住时 is_advancing=false', JSON.parse(advancingStop.entry.message).payload.data.is_advancing === false, advancingStop.entry.message)

  // 位置重新前进 → 恢复推进
  fixture.positionMs += 200
  ctx.__test.firePlayerEvent('clock')
  const sinceAdvancingResume = stub.received.length
  mainConn.sendCommand('get_playback_state')
  const advancingResume = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"action":"position"'),
    5000,
    sinceAdvancingResume,
  )
  check('恢复推进后 is_advancing=true', JSON.parse(advancingResume.entry.message).payload.data.is_advancing === true, advancingResume.entry.message)

  const getSettings = commands.get('bridge-get-settings')
  const settings = typeof getSettings === 'function' ? await getSettings({}) : null
  check('设置命令读取配置', settings && settings.serverUrl === `ws://127.0.0.1:${port}` && settings.autoReconnect === true && settings.autoLaunch === true, JSON.stringify(settings))

  // 设置保存 → 断开重连
  const totalBeforeSave = stub.totalMainConnections
  const saveSettings = commands.get('bridge-save-settings')
  await saveSettings({ serverUrl: `ws://127.0.0.1:${port}`, autoReconnect: true, autoLaunch: false })
  const savedSettings = typeof getSettings === 'function' ? await getSettings({}) : null
  check('保存后 autoLaunch 配置生效', savedSettings && savedSettings.autoLaunch === false, JSON.stringify(savedSettings))
  await stub.waitMainConnection(8000, totalBeforeSave)
  check('保存设置后重连成功', stub.totalMainConnections > totalBeforeSave)

  console.log('\n[场景 8] 断线重连与 ping')
  // 断开当前主连接（保留 stub 服务端），期待 5s 后自动重连
  const totalBeforeDrop = stub.totalMainConnections
  const reconnectSince = stub.received.length
  stub.mainConnections[stub.mainConnections.length - 1].socket.destroy()
  await stub.waitMainConnection(10000, totalBeforeDrop)
  check('断线 5s 后自动重连', stub.totalMainConnections > totalBeforeDrop)
  // 当前曲目（高潮歌E）模型仍有标记：握手 MusicData 直接带上，且不发起任何 kugou 查询
  const reconnectMusic = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"') && entry.message.includes('高潮歌E'),
    8000,
    reconnectSince,
  )
  const reconnectMarker = JSON.parse(reconnectMusic.entry.message).payload.Metadata.Marker
  check('重连后 MusicData 直接读取宿主模型带上 Marker', JSON.stringify(reconnectMarker) === JSON.stringify({ position_start: 60000, position_end: 120000 }), reconnectMusic.entry.message.slice(0, 200))
  check('重连不发起 kugou.songClimax 查询', legacyClimaxCalls().length === 0, `共 ${legacyClimaxCalls().length} 次查询`)

  const pingMessage = await stub.waitMessage(entry => entry.kind === 'main' && entry.message.includes('"type":"ping"'), 12000)
  check('收到 10s 周期 ping', Boolean(pingMessage))

  console.log('\n[场景 9] 停用通知')
  const disabledBefore = stub.received.length
  bridge.deactivate()
  const disabledMessage = await stub.waitMessage(entry => entry.kind === 'main' && entry.message.includes('"action":"disabled"'), 5000)
  check('停用后发送 disabled 命令', Boolean(disabledMessage))
  void disabledBefore
  check('停用后播放器属性信号监听全部断开', ctx.__test.signalListenerCount() === 0, `剩余 ${ctx.__test.signalListenerCount()} 个未断开`)
  check('定时器全部回收', timers.every(timer => timer.disposed), `${timers.filter(timer => !timer.disposed).length} 个未回收`)

  await stub.shutdown()

  console.log(`\n========== 自测结果: ${checks - failures.length}/${checks} 通过 ==========`)
  if (failures.length > 0) {
    console.error('失败项:', failures)
    process.exit(1)
  }
  process.exit(0)
}

main().catch(error => {
  console.error('[selftest] 异常终止:', error)
  process.exit(1)
})
