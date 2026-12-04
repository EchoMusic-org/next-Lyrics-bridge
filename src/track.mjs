// 曲目身份与队列方向判断（Next 宿主快照结构）
import { splitArtists, toText } from './utils.mjs'

// ctx.player.snapshot.track 的结构（PlaybackTrack）：
// { id, hash, title, artist, album, cover, songId, albumId, durationMs }

// 从归一化快照取曲目身份：队列行 resourceId 的格式为 "id/hash"（云音乐）或本地文件路径
export function getTrackIdentity(snapshot) {
  const track = snapshot?.track && typeof snapshot.track === 'object' ? snapshot.track : null
  if (!track) return null
  const id = toText(track.id)
  const hash = toText(track.hash)
  const songId = toText(track.songId)
  const trackKey = id && hash ? `${id}/${hash}` : (hash || songId || id)
  if (!trackKey) return null
  return { trackKey, id, hash, songId }
}

export function getTrackKey(snapshot) {
  return getTrackIdentity(snapshot)?.trackKey || ''
}

// 协议 Metadata.id：优先曲目 id，其次 songId / hash
export function getTrackProtocolId(snapshot) {
  const identity = getTrackIdentity(snapshot)
  return identity ? (identity.id || identity.songId || identity.hash) : ''
}

// 服务端 set_favorite 的 id 校验候选
export function getTrackIdentityCandidates(snapshot) {
  const identity = getTrackIdentity(snapshot)
  if (!identity) return []
  return Array.from(new Set([identity.id, identity.songId, identity.hash, identity.trackKey].filter(Boolean)))
}

// 歌手列表：Next 快照只有 artist 字符串，按分隔符拆分
export function getTrackArtists(snapshot) {
  const track = snapshot?.track || {}
  return splitUnique(snapshot?.artist || track.artist)
}

function splitUnique(value) {
  return Array.from(new Set(splitArtists(value)))
}

// 队列行身份匹配：resourceId 可能是 "id/hash" 或本地路径
function queueRowMatches(resourceId, identity) {
  const rid = toText(resourceId)
  if (!rid || !identity) return false
  if (rid === identity.trackKey) return true
  if (identity.id && identity.hash && rid === `${identity.id}/${identity.hash}`) return true
  if (identity.hash && rid.endsWith(`/${identity.hash}`)) return true
  if (identity.id && rid.startsWith(`${identity.id}/`)) return true
  return false
}

// 切歌方向判断：在播放队列中寻找新旧曲目的行索引，后者更大视为下一首。
// 队列经 ctx.player.queue（只读模型）逐行探测，超出范围时 row() 返回空对象。
export function detectTrackDirection(ctx, previousIdentity, nextIdentity) {
  try {
    const queue = ctx.player?.queue
    if (!queue || typeof queue.row !== 'function') return 'next'
    if (!previousIdentity || !nextIdentity) return 'next'

    let previousIndex = -1
    let nextIndex = -1
    for (let row = 0; row < 2000; row++) {
      const item = queue.row(row)
      if (!item || typeof item !== 'object' || Object.keys(item).length === 0) break
      if (previousIndex < 0 && queueRowMatches(item.resourceId, previousIdentity)) previousIndex = row
      if (nextIndex < 0 && queueRowMatches(item.resourceId, nextIdentity)) nextIndex = row
      if (previousIndex >= 0 && nextIndex >= 0) break
    }
    if (previousIndex >= 0 && nextIndex >= 0) {
      return nextIndex > previousIndex ? 'next' : 'prev'
    }
  } catch { }
  return 'next'
}

// 插值进度：以上次快照位置 + 流逝时间外推（seek 同步与 get_playback_state 使用）
export function getInterpolatedPositionMs(state) {
  const snapshot = state.latestSnapshot
  const isPlaying = snapshot?.isPlaying === true
  if (isPlaying && state.lastPositionTimestamp > 0) {
    const elapsed = Date.now() - state.lastPositionTimestamp
    return Math.max(0, state.lastPositionMs + elapsed)
  }
  return snapshot?.positionMs || 0
}

// 记录一次进度采样，推导进度是否真实推进。
// 宿主快照没有 isAdvancing：缓冲、引擎 seek 期间位置停住而 isPlaying 仍为 true，
// 服务端若继续外推，恢复推进后必须把已经显示出去的进度退回来。
export function noteProgressSample(state, positionMs, isPlaying) {
  const advanced = positionMs !== state.lastPositionMs
  state.lastIsAdvancing = isPlaying && advanced
}

// 播放进度是否真实推进：非播放态恒为 false
export function isPlaybackAdvancing(state) {
  return state.latestSnapshot?.isPlaying === true && state.lastIsAdvancing === true
}
