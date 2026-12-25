// 播放状态订阅与差分：把宿主 player/lyrics 的快照流差分为协议事件
// （切歌方向 / 播放暂停 / 非自然 seek / 歌词变更 / 收藏音量播放模式）
import { SEEK_THRESHOLD_MS } from './constants.mjs'
import { resetClimaxMarker, syncClimaxMarker } from './climax.mjs'
import { sendMusicData, getMusicDataKey } from './musicdata.mjs'
import { sendFavoriteState } from './favorite.mjs'
import { sendPlayModeState } from './playmode.mjs'
import { sendVolumeState } from './volume.mjs'
import { detectTrackDirection, getTrackIdentity, getTrackKey, getTrackProtocolId, noteProgressSample } from './track.mjs'
import { toText } from './utils.mjs'
import { isWsOpen, sendPluginCommand } from './websocket.mjs'

// 宿主 player.snapshot → 插件归一化快照（全为毫秒/布尔/枚举数值）
export function normalizeSnapshot(raw) {
  const track = raw?.track && typeof raw.track === 'object' ? raw.track : null
  return {
    track,
    trackKey: getTrackKey({ track }),
    title: toText(raw?.title || track?.title),
    artist: toText(raw?.artist || track?.artist),
    cover: toText(raw?.cover || track?.cover),
    positionMs: Math.max(0, Number(raw?.positionMs) || 0),
    durationMs: Math.max(0, Number(raw?.durationMs) || 0),
    isPlaying: raw?.playing === true,
    favorite: raw?.favorite === true,
    volume: Number(raw?.volume) || 0,
    playMode: Number(raw?.playMode) || 0,
  }
}

// 读取宿主当前快照（属性读取，无需异步）
export function readSnapshot(ctx) {
  try {
    const raw = ctx.player?.snapshot
    if (raw && typeof raw === 'object') return normalizeSnapshot(raw)
  } catch { }
  return null
}

// 读取最新快照并初始化差分基线；连接重建时补发切歌语义
export async function refreshLatestSnapshot(state, ctx) {
  const snapshot = readSnapshot(ctx)
  if (!snapshot) return state.latestSnapshot
  state.latestSnapshot = snapshot

  const trackKey = snapshot.trackKey
  if (trackKey && !state.lastTrackKey) {
    state.lastTrackKey = trackKey
    state.lastTrackIdentity = getTrackIdentity(snapshot)
    state.watchTrackKey = trackKey
    return snapshot
  }
  // 断线重连期间发生的切歌：按 trackchange 语义补发方向与 MusicData
  if (trackKey && trackKey !== state.lastTrackKey) {
    handleTrackChange(state, ctx, snapshot)
  }
  return snapshot
}

// player.on 事件分发（payload 为宿主完整快照）
export function handlePlayerEvent(state, ctx, event, raw) {
  if (state.disposed) return
  const snapshot = normalizeSnapshot(raw)
  state.latestSnapshot = snapshot

  switch (event) {
    case 'trackchange':
      handleTrackChange(state, ctx, snapshot)
      break
    case 'play':
      handlePlayState(state, ctx, snapshot, true)
      break
    case 'pause':
      handlePlayState(state, ctx, snapshot, false)
      break
    case 'clock':
      handleProgress(state, ctx, snapshot)
      break
    default:
      break
  }
  syncClimaxMarker(state, ctx)
}

// 切歌：重置差分基线，按队列索引判断方向后推送
function handleTrackChange(state, ctx, snapshot) {
  const newTrackKey = snapshot.trackKey
  if (!newTrackKey) return

  if (newTrackKey === state.lastTrackKey) {
    // trackchange 事件理应只在曲目变化时出现；这里兜底刷新身份
    state.lastTrackIdentity = getTrackIdentity(snapshot)
    return
  }

  const previousIdentity = state.lastTrackIdentity
  state.lastTrackKey = newTrackKey
  state.lastTrackIdentity = getTrackIdentity(snapshot)
  state.lastSentMusicDataKey = ''
  state.lastPositionMs = snapshot.positionMs
  state.lastPositionTimestamp = Date.now()
  state.lastIsPlaying = snapshot.isPlaying
  state.watchTrackKey = newTrackKey
  resetClimaxMarker(state)

  if (!isWsOpen(state)) return

  const direction = previousIdentity
    ? detectTrackDirection(ctx, previousIdentity, state.lastTrackIdentity)
    : 'next'
  sendPluginCommand(state, direction, { position_ms: snapshot.positionMs })
  // 高潮标记直接读宿主模型：首个 MusicData 组装时模型可能尚未就绪，
  // 就绪后由 climaxchange 触发 syncClimaxMarker 补发
  void sendMusicData(state, ctx, { force: true, expectedTrackKey: newTrackKey })
}

// 播放/暂停状态变化
function handlePlayState(state, ctx, snapshot, isPlaying) {
  if (isPlaying === state.lastIsPlaying) {
    state.lastPositionMs = snapshot.positionMs
    state.lastPositionTimestamp = Date.now()
    return
  }

  state.lastIsPlaying = isPlaying
  state.lastPositionMs = snapshot.positionMs
  state.lastPositionTimestamp = Date.now()

  if (isWsOpen(state)) {
    sendPluginCommand(state, isPlaying ? 'play' : 'pause', { position_ms: snapshot.positionMs })
  }
}

// 进度心跳：更新插值基线，并检测非自然 seek（仅播放中，服务端触发的 seek 已标记豁免）
function handleProgress(state, ctx, snapshot) {
  const now = Date.now()
  const newPositionMs = snapshot.positionMs
  const isPlaying = snapshot.isPlaying

  if (isPlaying && state.lastIsPlaying && state.lastPositionTimestamp > 0) {
    const elapsed = now - state.lastPositionTimestamp
    const expectedPosition = state.lastPositionMs + elapsed
    const diff = Math.abs(newPositionMs - expectedPosition)

    if (diff > SEEK_THRESHOLD_MS && !state.lastServerSeekTriggered && isWsOpen(state)) {
      sendPluginCommand(state, 'seek', { position_ms: newPositionMs, cause: 'user' })
    }
  }

  // 推进判定：交给 track.mjs 采样记录，缓冲 / 引擎 seek 期间位置停住时
  // 服务端据此暂停外推，避免恢复推进后进度回退
  noteProgressSample(state, newPositionMs, isPlaying)
  state.lastPositionMs = newPositionMs
  state.lastPositionTimestamp = now
  if (state.lastIsPlaying !== isPlaying) state.lastIsPlaying = isPlaying
}

// 属性信号差分（favoriteChanged/volumeChanged/playModeChanged/durationMsChanged）：
// 同曲目收藏变化 / 音量 / 播放模式 / 时长变化后的高潮标记
export function handleStateWatch(state, ctx) {
  if (state.disposed) return
  const snapshot = readSnapshot(ctx)
  if (!snapshot) return
  state.latestSnapshot = snapshot

  const trackKey = snapshot.trackKey
  const isSameTrack = trackKey && trackKey === state.watchTrackKey
  if (trackKey) state.watchTrackKey = trackKey

  if (isSameTrack && isWsOpen(state)) {
    const favoriteKey = `${getTrackProtocolId(snapshot)}:${snapshot.favorite ? '1' : '0'}`
    if (state.lastSentFavoriteStateKey && favoriteKey !== state.lastSentFavoriteStateKey) {
      sendFavoriteState(state, snapshot.favorite === true)
      void sendMusicData(state, ctx, { force: true, reason: 'favorite-change' })
    }
  }

  sendVolumeState(state, ctx)
  sendPlayModeState(state, ctx)
  syncClimaxMarker(state, ctx)
}

// 歌词快照（ctx.lyrics.onSnapshot）：歌词保存在独立状态字段 state.lyric 上，
// 不随每次快照事件重建（宿主在同一歌词文档内复用同一个只读 lines 数组，
// 引用变化即文档更换）
export function handleLyricSnapshot(state, ctx, payload) {
  if (state.disposed) return

  if (payload?.lines && payload.lines !== state.lastLyricLinesRef) {
    state.lastLyricLinesRef = payload.lines
    state.lyricDocSeq += 1
  }
  const lines = Array.isArray(payload?.lines) ? payload.lines : []
  state.lyric = {
    revision: state.lyricDocSeq,
    lines,
    lineCount: lines.length,
  }

  if (!isWsOpen(state)) return
  const snapshot = state.latestSnapshot
  if (!snapshot) return
  const musicDataKey = getMusicDataKey(state, snapshot, ctx)
  if (state.lastSentMusicDataKey && state.lastSentMusicDataKey !== musicDataKey) {
    void sendMusicData(state, ctx, { force: true, expectedTrackKey: snapshot.trackKey })
  }
}

// 订阅宿主播放器/歌词流
export async function initNowPlayingSubscription(state, ctx) {
  await refreshLatestSnapshot(state, ctx)

  if (state.latestSnapshot) {
    state.lastIsPlaying = state.latestSnapshot.isPlaying === true
    state.lastPositionMs = state.latestSnapshot.positionMs
    state.lastPositionTimestamp = Date.now()
    // 初始化时无上一次采样可比：播放态假定推进，等首个时钟事件再判定
    state.lastIsAdvancing = state.latestSnapshot.isPlaying === true
    state.watchTrackKey = state.latestSnapshot.trackKey
  }

  // 播放器事件：切歌 / 播放暂停 / 进度心跳 / 高潮模型变化
  const events = [
    ['trackchange', 'bridge-trackchange'],
    ['play', 'bridge-play'],
    ['pause', 'bridge-pause'],
    ['clock', 'bridge-clock'],
    ['climaxchange', 'bridge-climaxchange'],
  ]
  for (const [event, id] of events) {
    state.playerEventLeases.push(ctx.player.on(id, event, raw => handlePlayerEvent(state, ctx, event, raw)))
  }

  // 收藏 / 音量 / 播放模式 / 时长差分：ctx.onPlayerChanged 已被宿主移除，
  // 按迁移指南直接连接具体属性信号（connect 与 disconnect 使用同一 handler 引用，
  // 包装为 disposable 挂进 playerEventLeases，由 disposeBridge 在停用/销毁时统一断开）
  const stateWatchSignals = ['favoriteChanged', 'volumeChanged', 'playModeChanged', 'durationMsChanged']
  for (const name of stateWatchSignals) {
    const signal = ctx.player?.[name]
    if (!signal || typeof signal.connect !== 'function') continue
    const handler = () => handleStateWatch(state, ctx)
    signal.connect(handler)
    state.playerEventLeases.push({
      dispose() {
        signal.disconnect(handler)
      },
    })
  }

  // 歌词快照（含逐字/翻译/音译，immediate 立即交付初始数据）
  state.lyricLease = ctx.lyrics.onSnapshot('bridge-lyrics', payload => handleLyricSnapshot(state, ctx, payload), true)
}
