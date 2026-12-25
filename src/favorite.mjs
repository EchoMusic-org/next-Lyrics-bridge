// 收藏同步：宿主收藏状态 ↔ 协议 set_favorite
// Next 没有按曲目定向收藏的接口，只能通过 ctx.player.control('favorite') 翻转
// 当前曲目的收藏状态；因此先与快照中的 favorite 比对，状态一致时不动作。
import { awaitOperation } from 'echo:plugin-sdk'
import { sendMusicData } from './musicdata.mjs'
import { getTrackIdentityCandidates, getTrackProtocolId } from './track.mjs'
import { toText } from './utils.mjs'
import { sendPluginCommand } from './websocket.mjs'
import { readSnapshot } from './snapshot.mjs'

// 向服务端同步当前曲目收藏状态
export function sendFavoriteState(state, isFavorite, options = {}) {
  const snapshot = state.latestSnapshot
  const id = getTrackProtocolId(snapshot)
  if (!id) return false

  const stateKey = `${id}:${isFavorite === true ? '1' : '0'}`
  if (options.force !== true && state.lastSentFavoriteStateKey === stateKey) return true

  const sent = sendPluginCommand(state, 'set_favorite', {
    id,
    is_favorite: isFavorite === true,
  })
  if (sent) state.lastSentFavoriteStateKey = stateKey
  return sent
}

// 服务端反向设置收藏状态
export async function handleSetFavorite(state, ctx, data) {
  if (typeof data?.is_favorite !== 'boolean') return

  const snapshot = state.latestSnapshot
  if (!snapshot?.track) return

  // 校验请求 id 属于当前曲目（协议可选字段）
  const requestedId = toText(data?.id)
  if (requestedId) {
    const candidates = getTrackIdentityCandidates(snapshot)
    if (!candidates.includes(requestedId)) return
  }

  const shouldFavorite = data.is_favorite === true

  // 状态一致：直接回发确认并刷新 MusicData
  if (snapshot.favorite === shouldFavorite) {
    sendFavoriteState(state, shouldFavorite, { force: true })
    void sendMusicData(state, ctx, { force: true, reason: 'favorite-noop' })
    return
  }

  try {
    await awaitOperation(ctx.player.control('favorite'))
  } catch {
    // 收藏操作失败或被取消时保持静默，避免外部服务端误以为状态已切换
    return
  }

  // 以翻转后的实际状态回发（favoriteChanged 信号的差分也会兜底）
  const next = readSnapshot(ctx)
  if (next) {
    state.latestSnapshot = next
    sendFavoriteState(state, next.favorite === true)
    void sendMusicData(state, ctx, { force: true, reason: 'favorite-command' })
  } else {
    sendFavoriteState(state, shouldFavorite, { force: true })
    void sendMusicData(state, ctx, { force: true, reason: 'favorite-command' })
  }
}
