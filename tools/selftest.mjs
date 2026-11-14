// 插件自测：Node 环境下用 Mock 宿主上下文 + 真实协议桩跑通插件全流程。
//
// 覆盖场景：
//   1. WS 握手 + 连接初始化推送（set_volume / set_play_mode / MusicData / subscribe / ping）
//   2. 服务端控制回传（next / set_volume / set_play_mode / set_favorite / seek）
//   3. seek 回环抑制（服务端触发的 seek 不回推）
//   4. 切歌差分 + 队列方向判断（next / prev）+ 新 MusicData
//   5. 同曲目歌词文档更新 → MusicData 重发
//   6. /seek 高频同步连接开启/更新/关闭
//   7. 断线自动重连 + 设置保存重连
//   8. deactivate 禁用通知
//
// 用法：node tools/selftest.mjs
import { register } from 'node:module'
import net from 'node:net'

register('./sdk-shim-hook.mjs', import.meta.url)

// —— 测试基础设施 ——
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

// —— ctx.net.tcp 的 Mock：包装真实 Node socket，语义与宿主一致 ——
class TcpMockConnection {
  constructor(socket) {
    this.socket = socket
    this._queue = []
    this._pendingReads = []
    this._eof = false
    this._closed = false
    socket.on('data', chunk => {
      const bytes = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)
      const pending = this._pendingReads.shift()
      if (pending) pending.resolve(bytes)
      else this._queue.push(bytes)
    })
    socket.on('end', () => {
      this._eof = true
      const pending = this._pendingReads.shift()
      if (pending) pending.resolve(null)
    })
    socket.on('error', error => {
      for (const pending of this._pendingReads.splice(0)) pending.reject('NetworkError', String(error))
    })
    socket.on('close', () => {
      this._closed = true
      for (const pending of this._pendingReads.splice(0)) {
        if (this._eof) pending.resolve(null)
        else pending.reject('ConnectionClosed', 'TCP connection closed')
      }
    })
  }

  read() {
    const op = new DeferredOp()
    if (this._queue.length) {
      op.resolve(this._queue.shift())
      return op
    }
    if (this._closed) {
      op.reject('ConnectionClosed', 'TCP connection is closed')
      return op
    }
    if (this._eof) {
      op.resolve(null)
      return op
    }
    this._pendingReads.push(op)
    return op
  }

  write(bytes) {
    const op = new DeferredOp()
    if (this._closed) {
      op.reject('ConnectionClosed', 'TCP connection is closed')
      return op
    }
    this.socket.write(Buffer.from(new Uint8Array(bytes)), () => op.resolve(null))
    return op
  }

  close() {
    if (this._closed) return
    this._closed = true
    for (const pending of this._pendingReads.splice(0)) pending.reject('ConnectionClosed', 'closed by client')
    this.socket.destroy()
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
  const stateWatchers = []
  let lyricWatcher = null

  const ctx = {
    id: 'next-Lyrics-bridge',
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
      // 封面下载 Mock：一律返回 3 字节 "IMG"
      request: () => {
        const bytes = new TextEncoder().encode('IMG')
        const buffer = new ArrayBuffer(bytes.length)
        new Uint8Array(buffer).set(bytes)
        return immediateOp(buffer)
      },
      tcp: {
        connect: opts => {
          const op = new DeferredOp()
          const socket = net.connect(opts.port, opts.host)
          socket.on('connect', () => op.resolve(new TcpMockConnection(socket)))
          socket.on('error', error => {
            if (op.state === 0) op.reject('NetworkError', String(error))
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
    onPlayerChanged: (id, callback) => {
      stateWatchers.push(callback)
      return fakeLease()
    },
    lyrics: {
      onSnapshot: (id, callback, immediate) => {
        lyricWatcher = callback
        if (immediate !== false) queueMicrotask(() => callback(buildLyricPayload()))
        return fakeLease()
      },
    },
    player: {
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
    },
    // —— 测试驱动接口 ——
    __test: {
      firePlayerEvent: event => {
        const handler = eventHandlers[event]
        if (handler) handler(buildSnapshot())
      },
      fireStateWatch: () => {
        for (const watcher of [...stateWatchers]) watcher()
      },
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
    volume: 75, // 协议音量 50
    playMode: 0, // ListLoop → 'list'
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

  const mainConn = await stub.waitMainConnection(5000, firstMainSince)
  check('主连接已建立', Boolean(mainConn))

  const receivedVolume = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_volume"'),
    5000,
  )
  const volumeMessage = JSON.parse(receivedVolume.entry.message)
  check('连接后推送当前音量（75→协议 50）', volumeMessage.payload.data.volume === 50, JSON.stringify(volumeMessage.payload.data))

  const receivedPlayMode = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_play_mode"'),
    5000,
  )
  const playModeMessage = JSON.parse(receivedPlayMode.entry.message)
  check('连接后推送当前播放模式（ListLoop→list）', playModeMessage.payload.data.mode === 'list', JSON.stringify(playModeMessage.payload.data))

  const receivedMusicData = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"MusicData"'),
    8000,
  )
  const musicData = JSON.parse(receivedMusicData.entry.message)
  check('MusicData.id 为曲目 id', musicData.payload.Metadata.id === '123', musicData.payload.Metadata.id)
  check('MusicData 标题/歌手', musicData.payload.Metadata.title === '歌名A' && JSON.stringify(musicData.payload.Metadata.artists) === JSON.stringify(['歌手A', '歌手B']))
  check('MusicData 封面 base64（Mock 下载）', musicData.payload.Metadata.cover_base64 === 'SU1H', musicData.payload.Metadata.cover_base64)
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
  check('set_volume 80 → setVolume(120)（0..100→0..150 映射）', volumeCall.value === 120, String(volumeCall.value))

  mainConn.sendCommand('set_play_mode', { mode: 'random' })
  await waitFor("control('mode') 被调用", 3000, () => calls.find(call => call.type === 'control' && call.action === 'mode'))
  const modeCall = calls.find(call => call.type === 'control' && call.action === 'mode')
  check("set_play_mode random → control('mode', {value: 2})", modeCall.args.value === 2, JSON.stringify(modeCall.args))

  mainConn.sendCommand('set_favorite', { is_favorite: true, id: '123' })
  await waitFor("control('favorite') 被调用", 3000, () => calls.find(call => call.type === 'control' && call.action === 'favorite'))
  const favoriteConfirm = await stub.waitMessage(
    entry => entry.kind === 'main' && entry.message.includes('"set_favorite"'),
    5000,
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
  stub.mainConnections[stub.mainConnections.length - 1].socket.destroy()
  await stub.waitMainConnection(10000, totalBeforeDrop)
  check('断线 5s 后自动重连', stub.totalMainConnections > totalBeforeDrop)

  const pingMessage = await stub.waitMessage(entry => entry.kind === 'main' && entry.message.includes('"type":"ping"'), 12000)
  check('收到 10s 周期 ping', Boolean(pingMessage))

  console.log('\n[场景 9] 停用通知')
  const disabledBefore = stub.received.length
  bridge.deactivate()
  const disabledMessage = await stub.waitMessage(entry => entry.kind === 'main' && entry.message.includes('"action":"disabled"'), 5000)
  check('停用后发送 disabled 命令', Boolean(disabledMessage))
  void disabledBefore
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
