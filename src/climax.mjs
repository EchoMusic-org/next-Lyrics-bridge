// 歌曲高潮标记：直接读取宿主 player.climax 只读模型（playback.climax feature），
// 与宿主进度条使用同一份数据；模型行为 0-1 比例，按快照时长换算为协议毫秒。
// 无需 kugouApi，也不追加网络请求（宿主 0.1.12+）。
import { sendMusicData } from './musicdata.mjs'
import { getTrackKey } from './track.mjs'
import { isWsOpen } from './websocket.mjs'

// 从宿主模型取最早一段高潮。行格式 { start, end }：0-1 比例，二者相等表示单点；
// 宿主已按起点排序并应用间距去重，这里仍防御性遍历，保证只取最早一段
export function readClimaxSegment(model, durationMs) {
  if (!model || typeof model !== 'object' || typeof model.row !== 'function' || !(durationMs > 0)) return null
  const count = Number(model.count) || 0
  let earliest = null
  for (let index = 0; index < count; index++) {
    const row = model.row(index)
    if (!row || typeof row !== 'object') continue
    const start = Number(row.start)
    if (!Number.isFinite(start) || start <= 0 || start >= 1) continue
    // 严格小于才替换：起点相同的段保留先出现的，与宿主稳定排序结果一致
    if (earliest && earliest.start <= start) continue

    const end = Number(row.end)
    const endFraction = Number.isFinite(end) && end > start ? Math.min(end, 1) : start
    const startMs = Math.round(start * durationMs)
    const endMs = Math.max(startMs, Math.round(endFraction * durationMs))
    earliest = { start, startMs, endMs }
  }
  return earliest
}

export function buildClimaxMarker(segment) {
  if (!segment) return null
  const marker = { position_start: segment.startMs }
  if (segment.endMs > segment.startMs) marker.position_end = segment.endMs
  return marker
}

// 当前快照对应曲目的高潮标记。模型始终对应当前曲目，切歌时由宿主清空/重载；
// 时长未知时宿主模型 count 为 0，时长就绪后宿主会重新归一化并通知
export function getClimaxMarker(ctx, snapshot) {
  return buildClimaxMarker(readClimaxSegment(ctx?.player?.climax, snapshot?.durationMs))
}

export function getClimaxMarkerKey(ctx, snapshot) {
  const marker = getClimaxMarker(ctx, snapshot)
  if (!marker) return ''
  return `${marker.position_start}:${marker.position_end == null ? '' : marker.position_end}`
}

// 切歌时调用：丢弃上一首的补发去重键（模型由宿主自行清空）
export function resetClimaxMarker(state) {
  state.climaxSyncedKey = ''
}

// 比对当前标记键，变化且有值时补发一次完整 MusicData。
// 模型异步到达、时长变化后重新归一化都会经 climaxchange 或播放器事件触发
export function syncClimaxMarker(state, ctx) {
  const snapshot = state.latestSnapshot
  const key = getClimaxMarkerKey(ctx, snapshot)
  if (key === state.climaxSyncedKey) return
  state.climaxSyncedKey = key
  if (!key || !isWsOpen(state)) return
  // 不强制发送：标记已计入 MusicData 去重键，其他分支抢先发过时直接跳过
  void sendMusicData(state, ctx, { reason: 'climax-change', expectedTrackKey: getTrackKey(snapshot) })
}
