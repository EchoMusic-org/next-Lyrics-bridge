// 插件入口：EchoMusicNext 灵动岛歌词桥接
//
// 功能：把宿主的歌词与播放状态通过 WebSocket 推送给外部歌词软件
// EchoMusic-Lyrics-WinIsland（Windows 灵动岛歌词），并接收其播放控制指令。
// 协议与旧版 Lyrics-bridge 完全兼容；辅助进程 exe 仅随 Windows 构建，
// 由 CI 打包进插件，本插件仅在 Windows 平台自动拉起。
import { awaitOperation } from 'echo:plugin-sdk'
import { PROCESS_CWD, PROCESS_EXECUTABLE } from './constants.mjs'
import { readAutoLaunch } from './config.mjs'
import { createState } from './state.mjs'
import { cancelTimer } from './timers.mjs'
import { defineSettings } from './settings.mjs'
import { initNowPlayingSubscription } from './snapshot.mjs'
import { connect, disconnect, isWsOpen, send, sendPluginCommand } from './websocket.mjs'

// 自动启动辅助进程（仅 Windows；用户可在设置中关闭）
async function launchHelper(state, ctx) {
  if (state.disposed) return

  // 辅助进程仅有 Windows 构建；Qt 全局对象在宿主 QML/JS 环境中可用，
  // Node 自测环境下无 Qt，视为非 Windows 平台
  if (typeof Qt === 'undefined' || Qt.platform?.os !== 'windows') return

  const isEnabled = await readAutoLaunch(ctx)
  if (!isEnabled) return

  try {
    const result = await awaitOperation(ctx.process.launch({
      executable: PROCESS_EXECUTABLE,
      args: [],
      cwd: PROCESS_CWD,
    }))
    if (result) state.helperProcesses.push(result)
  } catch (error) {
    // 用户在授权弹窗取消时保持静默
    if (error?.code !== 'Canceled') {
      void ctx.toast.warning(error?.message || '启动辅助进程失败')
    }
  }
}

function disposeBridge(state, ctx) {
  if (state.disposed) return
  state.disposed = true

  cancelTimer(state, 'seekClearLease')

  // 通知服务端插件被禁用
  if (isWsOpen(state)) {
    send(state, {
      type: 'command',
      source: 'plugin',
      payload: { action: 'disabled', data: {} },
    })
  }

  // 终止外部辅助进程（ctx 为空时宿主也会随 scope 退役排空进程）
  if (ctx) {
    for (const process of state.helperProcesses) {
      try {
        void ctx.process.terminate(process.id)
      } catch { }
    }
  }
  state.helperProcesses = []

  disconnect(state)

  // 摘除事件订阅
  for (const lease of state.playerEventLeases) {
    try { lease?.dispose() } catch { }
  }
  state.playerEventLeases = []
  for (const field of ['stateWatchLease', 'lyricLease']) {
    try { state[field]?.dispose() } catch { }
    state[field] = null
  }

  state.latestSnapshot = null
  state.lyric = null
  state.lastLyricLinesRef = null
  state.lastTrackKey = ''
  state.lastTrackIdentity = null
  state.climax = null
  state.climaxSyncedKey = ''
  state.lastSentMusicDataKey = ''
  state.lastSentFavoriteStateKey = ''
  state.lastSentVolumeKey = ''
  state.lastSentPlayModeKey = ''
  state.coverBase64Cache.clear()
}

// 当前激活上下文的状态（deactivate 与 onDispose 双路保险，disposeBridge 幂等）
let activeState = null

export async function activate(ctx) {
  const state = createState()
  activeState = state

  defineSettings(ctx, state)

  await initNowPlayingSubscription(state, ctx)
  await connect(state, ctx)
  void launchHelper(state, ctx)

  ctx.onDispose(() => {
    if (activeState === state) activeState = null
    disposeBridge(state, ctx)
  })
}

export function deactivate() {
  if (!activeState) return
  const state = activeState
  activeState = null
  // deactivate 与 onDispose 是两条回收路径，disposeBridge 幂等，先后触发无副作用
  disposeBridge(state, null)
}

export default activate
