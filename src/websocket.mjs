// WebSocket 协议层：连接生命周期、ping/重连、消息分发、/seek 高频同步
// 协议规范见 docs/接口文档.md（插件=客户端，WinIsland=服务端）
import { awaitOperation } from 'echo:plugin-sdk'
import {
  DEFAULT_SERVER_URL,
  MAX_SEEK_SYNC_INTERVAL_MS,
  MIN_SEEK_SYNC_INTERVAL_MS,
  PING_INTERVAL_MS,
  PLUGIN_AUTHOR,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  RECONNECT_DELAY_MS,
  SEEK_MARK_CLEAR_DELAY_MS,
  SEEK_PATH,
  TOAST_DURATION_MS,
  WS_DECLARED_BUFFERED_BYTES,
  WS_DECLARED_MESSAGE_BYTES,
} from './constants.mjs'
import { readConfig } from './config.mjs'
import { loadClimaxMarker } from './climax.mjs'
import { handleSetFavorite, sendFavoriteState } from './favorite.mjs'
import { sendMusicData } from './musicdata.mjs'
import { handleSetPlayMode, sendPlayModeState } from './playmode.mjs'
import { refreshLatestSnapshot } from './snapshot.mjs'
import { nextSeq } from './state.mjs'
import { cancelTimer, setTimer } from './timers.mjs'
import { getInterpolatedPositionMs, isPlaybackAdvancing } from './track.mjs'
import { toSeekMs, toText } from './utils.mjs'
import { handleSetVolume, sendVolumeState } from './volume.mjs'
import { WS_CONNECTING, WS_OPEN, WebSocketClient } from './wsClient.mjs'

export function isWsOpen(state) {
  return state.ws && state.ws.readyState === WS_OPEN
}

export function send(state, msg) {
  if (!isWsOpen(state)) return false
  try {
    state.ws.send(JSON.stringify(msg))
    return true
  } catch {
    return false
  }
}

export function sendPluginCommand(state, action, data = {}) {
  return send(state, {
    type: 'command',
    source: 'plugin',
    payload: { action, data },
  })
}

function subscribe(state) {
  send(state, {
    type: 'subscribe',
    seq: nextSeq(state),
    payload: { events: ['control', 'state', 'media'] },
  })
}

function startPing(state, ctx) {
  setTimer(ctx, state, 'pingLease', PING_INTERVAL_MS, true, () => {
    send(state, { type: 'ping' })
  })
}

function stopPing(state) {
  cancelTimer(state, 'pingLease')
}

// —— /seek 高频进度同步 ——
function isSeekWsOpen(state) {
  return state.seekWs && state.seekWs.readyState === WS_OPEN
}

function normalizeSeekSyncInterval(data) {
  const value = Number(data?.interval)
  if (!Number.isFinite(value)) return null
  if (value < MIN_SEEK_SYNC_INTERVAL_MS || value > MAX_SEEK_SYNC_INTERVAL_MS) return null
  return Math.round(value)
}

// 主连接地址 + /seek 路径（服务端同端口区分路径）
function buildSeekSyncUrl(serverUrl) {
  const rawUrl = toText(serverUrl)
  if (!/^ws:\/\//i.test(rawUrl)) return ''
  // 去掉查询串/片段与已有路径，仅保留 ws://host:port
  const withoutSuffix = rawUrl.split('?')[0].split('#')[0].replace(/\/+$/, '')
  const parts = withoutSuffix.split('/')
  return `${parts.slice(0, 3).join('/')}${SEEK_PATH}`
}

function clearSeekSyncState(state) {
  cancelTimer(state, 'seekLease')

  if (state.seekWs) {
    state.seekWs.onopen = null
    state.seekWs.onmessage = null
    state.seekWs.onclose = null
    state.seekWs.onerror = null
    try { state.seekWs.close() } catch { }
    state.seekWs = null
  }

  state.seekConnecting = false
  state.seekInterval = 0
}

function stopSeekSync(state) {
  state.seekSyncToken += 1
  clearSeekSyncState(state)
}

function sendSeekSyncPosition(state) {
  if (state.disposed || !isSeekWsOpen(state)) return false

  try {
    state.seekWs.send(JSON.stringify({
      position_ms: getInterpolatedPositionMs(state),
      is_playing: state.latestSnapshot?.isPlaying === true,
    }))
    return true
  } catch {
    stopSeekSync(state)
    return false
  }
}

function scheduleSeekSyncPush(state, ctx) {
  cancelTimer(state, 'seekLease')
  if (state.disposed || !state.seekInterval || !isSeekWsOpen(state)) return

  setTimer(ctx, state, 'seekLease', state.seekInterval, true, () => {
    if (!sendSeekSyncPosition(state)) cancelTimer(state, 'seekLease')
  })
}

async function startSeekSync(state, ctx, data) {
  const interval = normalizeSeekSyncInterval(data)
  if (interval == null) {
    stopSeekSync(state)
    return
  }

  const token = state.seekSyncToken + 1
  state.seekSyncToken = token
  clearSeekSyncState(state)
  state.seekInterval = interval
  state.seekConnecting = true

  let serverUrl = ''
  try {
    serverUrl = (await readConfig(ctx)).serverUrl
  } catch {
    if (state.seekSyncToken === token) stopSeekSync(state)
    return
  }

  if (state.disposed || state.seekSyncToken !== token) return

  const seekUrl = buildSeekSyncUrl(serverUrl)
  if (!seekUrl) {
    stopSeekSync(state)
    return
  }

  try {
    const socket = new WebSocketClient(ctx, seekUrl)
    state.seekWs = socket

    socket.onopen = () => {
      if (state.disposed || state.seekSyncToken !== token || state.seekWs !== socket) {
        try { socket.close() } catch { }
        return
      }

      state.seekConnecting = false
      if (!sendSeekSyncPosition(state)) return
      scheduleSeekSyncPush(state, ctx)
    }

    socket.onclose = () => {
      if (state.seekWs !== socket) return
      state.seekSyncToken += 1
      cancelTimer(state, 'seekLease')
      state.seekWs = null
      state.seekConnecting = false
      state.seekInterval = 0
    }

    socket.onerror = () => {
      if (state.seekWs === socket) stopSeekSync(state)
    }
  } catch {
    if (state.seekSyncToken === token) stopSeekSync(state)
  }
}

// update 只调整已启动的 /seek 同步，不负责主动建立连接
function updateSeekSync(state, ctx, data) {
  const interval = normalizeSeekSyncInterval(data)
  if (interval == null) {
    stopSeekSync(state)
    return
  }

  if (!state.seekWs && !state.seekConnecting && !state.seekLease) return

  state.seekInterval = interval
  if (isSeekWsOpen(state)) scheduleSeekSyncPush(state, ctx)
}

// —— 服务端命令处理 ——
function showNotification(ctx, data) {
  const title = toText(data?.title)
  const message = toText(data?.message)
  const text = [title, message].filter(Boolean).join(': ')
  if (text) void ctx.toast.info(text, TOAST_DURATION_MS)
}

function handleShowMainWindow(state, ctx) {
  // Next 宿主没有公开唤起主窗口的插件接口；
  // 按协议语义回发命令，由服务端拉起外部软件自己的主窗口
  sendPluginCommand(state, 'show_main_window', {})
}

async function runPlayerAction(ctx, action) {
  try {
    await awaitOperation(action())
  } catch { }
}

export function handleMessage(state, ctx, data) {
  try {
    const msg = JSON.parse(data)
    if (msg.type === 'pong' || msg.type === 'ack') return

    if (msg.type !== 'command') return
    const source = msg.source || 'server'
    const action = msg.payload?.action
    const actionData = msg.payload?.data
    if (source !== 'server') return

    switch (action) {
      case 'request_MusicData':
      // WinIsland 实际下发的是 request_track_lyrics（连接建立与歌词重试时），
      // 与文档中的 request_MusicData 语义相同：立即重发当前 MusicData
      case 'request_track_lyrics':
        void sendMusicData(state, ctx, { force: true, reason: 'request' })
        break
      case 'show_notification':
        showNotification(ctx, actionData)
        break
      case 'show_main_window':
        handleShowMainWindow(state, ctx)
        break
      case 'get_playback_state': {
        const snapshot = state.latestSnapshot
        sendPluginCommand(state, 'position', {
          position_ms: getInterpolatedPositionMs(state),
          duration_ms: Math.max(0, Number(snapshot?.durationMs) || 0),
          is_playing: snapshot?.isPlaying === true,
          // 缓冲 / 引擎 seek 期间位置停住，服务端据此暂停外推
          is_advancing: isPlaybackAdvancing(state),
        })
        break
      }
      case 'get_software_info':
        sendPluginCommand(state, 'software_info', {
          name: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          author: PLUGIN_AUTHOR,
        })
        break
      case 'upload_music_file':
        // v1 跳过：Next 插件 SDK 无法拿到当前曲目的可播 URL 或本地文件路径
        break
      case 'set_volume':
        void handleSetVolume(state, ctx, actionData)
        break
      case 'set_favorite':
        void handleSetFavorite(state, ctx, actionData)
        break
      case 'set_play_mode':
        void handleSetPlayMode(state, ctx, actionData)
        break
      case 'start_seek_sync':
        void startSeekSync(state, ctx, actionData)
        break
      case 'update_seek_sync':
        updateSeekSync(state, ctx, actionData)
        break
      case 'stop_seek_sync':
        stopSeekSync(state)
        break
      case 'play':
        void runPlayerAction(ctx, () => ctx.player.play())
        break
      case 'pause':
        void runPlayerAction(ctx, () => ctx.player.pause())
        break
      case 'toggle_play':
        void runPlayerAction(ctx, () => ctx.player.toggle())
        break
      case 'next':
        void runPlayerAction(ctx, () => ctx.player.next())
        break
      case 'prev':
        void runPlayerAction(ctx, () => ctx.player.previous())
        break
      case 'seek': {
        const seekMs = toSeekMs(actionData, msg.payload)
        if (seekMs != null) {
          // 标记为由服务端触发的 seek，防止进度推送形成闭环
          state.lastServerSeekTriggered = true
          setTimer(ctx, state, 'seekClearLease', SEEK_MARK_CLEAR_DELAY_MS, false, () => {
            state.lastServerSeekTriggered = false
          })
          void runPlayerAction(ctx, () => ctx.player.seek(seekMs))
        }
        break
      }
      default:
        break
    }
  } catch {
    // 忽略解析错误
  }
}

// —— 连接生命周期 ——
export async function scheduleReconnect(state, ctx) {
  if (state.disposed) return

  let autoReconnect = true
  try {
    autoReconnect = (await readConfig(ctx)).autoReconnect
  } catch { }
  if (state.disposed || autoReconnect === false) return

  setTimer(ctx, state, 'reconnectLease', RECONNECT_DELAY_MS, false, () => {
    void connect(state, ctx)
  })
}

export async function connect(state, ctx) {
  if (state.disposed || state.connecting) return
  if (state.ws && (state.ws.readyState === WS_OPEN || state.ws.readyState === WS_CONNECTING)) return

  state.connecting = true

  let serverUrl = DEFAULT_SERVER_URL
  try {
    serverUrl = (await readConfig(ctx)).serverUrl
  } catch { }
  if (state.disposed) {
    state.connecting = false
    return
  }

  try {
    // 主连接声明大单消息上限，MusicData 整包（封面+逐字歌词）可送达；
    // /seek 高频连接消息极小，不声明，沿用宿主默认 1MiB
    const socket = new WebSocketClient(ctx, serverUrl, {
      maxMessageBytes: WS_DECLARED_MESSAGE_BYTES,
      maxBufferedBytes: WS_DECLARED_BUFFERED_BYTES,
    })
    state.ws = socket

    socket.onopen = () => {
      state.connecting = false
      void ctx.toast.success('已连接到 EchoMusic-Lyrics-WinIsland')

      // 连接后的握手推送：音量/播放模式/收藏 → MusicData → subscribe → ping
      // 收藏必须在此初始化基线：handleStateWatch 的差分依赖 lastSentFavoriteStateKey，
      // 若握手不发，应用内收藏变化将因基线为空而永远不上报
      void Promise.resolve().then(async () => {
        if (state.disposed || !isWsOpen(state)) return
        sendVolumeState(state, ctx, { force: true })
        sendPlayModeState(state, ctx, { force: true })

        await refreshLatestSnapshot(state, ctx)
        if (state.disposed || !isWsOpen(state)) return

        // 岛端音量上限是会话级状态，重连后需强制重新同步收藏与音量
        sendFavoriteState(state, state.latestSnapshot?.favorite === true, { force: true })

        await sendMusicData(state, ctx, { force: true, reason: 'connect' })
        subscribe(state)
        startPing(state, ctx)

        // 首次连接与断线重连：补查当前曲目尚未取得的高潮标记
        void loadClimaxMarker(state, ctx)
      })
    }

    socket.onmessage = event => handleMessage(state, ctx, event.data)

    socket.onclose = () => {
      state.connecting = false
      stopPing(state)
      stopSeekSync(state)
      if (state.ws === socket) state.ws = null
      void scheduleReconnect(state, ctx)
    }

    socket.onerror = () => {
      state.connecting = false
    }
  } catch {
    state.connecting = false
    void scheduleReconnect(state, ctx)
  }
}

export function disconnect(state) {
  cancelTimer(state, 'reconnectLease')
  stopPing(state)
  stopSeekSync(state)
  if (state.ws) {
    // 先摘掉回调再关闭，避免触发自动重连
    state.ws.onopen = null
    state.ws.onmessage = null
    state.ws.onclose = null
    state.ws.onerror = null
    try { state.ws.close() } catch { }
    state.ws = null
  }
  state.connecting = false
}
