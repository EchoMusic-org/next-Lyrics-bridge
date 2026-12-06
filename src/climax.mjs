// 歌曲高潮标记：经宿主 kugou 业务接口查询当前曲目的高潮片段，
// 换算为协议 Metadata.Marker（需 manifest 声明 kugouApi 能力）。
// Next 宿主自己的 PlaybackService.climax 没有暴露给插件，只能复用宿主同一接口再查一次。
// 上游暴露后改为直接读取，届时可去掉 kugouApi 声明（hoowhoami/EchoMusicNext#72）。
import { awaitOperation } from 'echo:plugin-sdk'
import { sendMusicData } from './musicdata.mjs'
import { getTrackKey } from './track.mjs'
import { toText } from './utils.mjs'
import { isWsOpen } from './websocket.mjs'

// 与宿主入参校验一致：酷狗 hash 为 32 位十六进制，其余曲目（本地文件等）没有高潮数据
export function isClimaxHash(hash) {
  return /^[0-9a-f]{32}$/i.test(toText(hash))
}

// 从宿主域数组（[{ start_ms, end_ms?, hash? }]）取最早的一段。
// 过滤与归一化规则对齐宿主 PlaybackClimaxModel：起点须落在 (0, 时长) 内，
// 结束点缺失按单点处理、倒置或越界则截断，保证与宿主进度条上第一段标记一致
export function pickClimaxSegment(segments, durationMs) {
  if (!Array.isArray(segments) || !(durationMs > 0)) return null

  const toMs = value => (value == null ? NaN : Number(value))
  let earliest = null
  for (const item of segments) {
    if (!item || typeof item !== 'object') continue
    const startMs = toMs(item.start_ms)
    if (!Number.isInteger(startMs) || startMs <= 0 || startMs >= durationMs) continue
    // 严格小于才替换：起点相同的段保留先出现的，与宿主稳定排序后的去重结果一致
    if (earliest && earliest.startMs <= startMs) continue

    const endMs = toMs(item.end_ms)
    earliest = {
      startMs,
      endMs: Number.isInteger(endMs) && endMs >= 0 ? Math.min(Math.max(endMs, startMs), durationMs) : startMs,
    }
  }
  return earliest
}

export function buildClimaxMarker(segment) {
  if (!segment) return null
  const marker = { position_start: segment.startMs }
  if (segment.endMs > segment.startMs) marker.position_end = segment.endMs
  return marker
}

// 当前快照对应曲目的高潮标记。查询结果只归属发起时的曲目；
// 片段按快照里的最新时长换算，对齐宿主 setDuration 的重新归一化
export function getClimaxMarker(state, snapshot) {
  const climax = state.climax
  if (!climax || climax.trackKey !== getTrackKey(snapshot)) return null
  return buildClimaxMarker(pickClimaxSegment(climax.segments, snapshot?.durationMs))
}

export function getClimaxMarkerKey(state, snapshot) {
  const marker = getClimaxMarker(state, snapshot)
  if (!marker) return ''
  return `${marker.position_start}:${marker.position_end == null ? '' : marker.position_end}`
}

// 切歌时调用：丢弃上一首的查询结果与在途查询
export function resetClimaxMarker(state) {
  state.climax = null
  state.climaxSyncedKey = ''
}

// 比对当前标记键，变化且有值时补发一次完整 MusicData。
// 时长可能晚于查询结果到位（引擎 duration-change），因此每次播放器事件后都要比对
export function syncClimaxMarker(state, ctx) {
  const snapshot = state.latestSnapshot
  const key = getClimaxMarkerKey(state, snapshot)
  if (key === state.climaxSyncedKey) return
  state.climaxSyncedKey = key
  if (!key || !isWsOpen(state)) return
  // 不强制发送：标记已计入 MusicData 去重键，其他分支抢先发过时直接跳过
  void sendMusicData(state, ctx, { reason: 'climax-change', expectedTrackKey: getTrackKey(snapshot) })
}

// 查询当前曲目的高潮片段。同一曲目已查询或在途时不重复发起；
// 失败（未声明 kugouApi、接口错误、请求被取消）不保留结果，下次触发（切歌 / 重连）时重试
export async function loadClimaxMarker(state, ctx) {
  const snapshot = state.latestSnapshot
  const trackKey = getTrackKey(snapshot)
  const hash = toText(snapshot?.track?.hash)
  if (state.disposed || !isWsOpen(state) || !trackKey || !isClimaxHash(hash)) return
  if (state.climax && state.climax.trackKey === trackKey) return

  const query = { trackKey, segments: null }
  state.climax = query
  try {
    query.segments = await awaitOperation(ctx.kugou.request('songClimax', { hash }))
  } catch {
    if (state.climax === query) state.climax = null
    return
  }
  // 查询期间已切歌：结果属于上一首，丢弃
  if (state.disposed || state.climax !== query) return
  syncClimaxMarker(state, ctx)
}
