// MusicData 消息组装与去重发送
import { getCoverBase64 } from './cover.mjs'
import { buildLyrics } from './lyrics.mjs'
import { nextSeq } from './state.mjs'
import { getPlayModeString } from './playmode.mjs'
import { getTrackArtists, getTrackKey, getTrackProtocolId } from './track.mjs'
import { toText } from './utils.mjs'
import { isWsOpen, send } from './websocket.mjs'

// 组装 MusicData 负载：Metadata + lyrics（歌词取自 state.lyric，见 snapshot.mjs）
export async function buildMusicDataPayload(state, ctx, snapshot) {
  const track = snapshot?.track || {}
  const artists = getTrackArtists(snapshot)
  const artistText = artists.length > 0 ? artists.join('、') : toText(snapshot?.artist || track.artist)
  const coverBase64 = await getCoverBase64(state, ctx, snapshot)

  const lyric = state.lyric || {}
  const lines = Array.isArray(lyric.lines) ? lyric.lines : []

  return {
    Metadata: {
      id: getTrackProtocolId(snapshot),
      title: toText(snapshot?.title || track.title),
      artist: artistText,
      artists,
      cover_base64: coverBase64,
      is_favorite: snapshot?.favorite === true,
      play_mode: getPlayModeString(state),
    },
    lyrics: buildLyrics(lines),
  }
}

// MusicData 去重键：曲目身份 + 歌词文档序号 + 行数 + 收藏 + 播放模式
export function getMusicDataKey(state, snapshot) {
  const trackKey = getTrackKey(snapshot)
  const lyric = state.lyric || {}
  const lineCount = Array.isArray(lyric.lines) ? lyric.lines.length : 0
  return `${trackKey}:${Number(lyric.revision) || 0}:${lineCount}:${snapshot?.favorite === true ? 'fav' : 'normal'}:${getPlayModeString(state)}`
}

export async function sendMusicData(state, ctx, options = {}) {
  const force = options.force === true

  if (state.disposed || !isWsOpen(state)) return false

  let snapshot = state.latestSnapshot
  if (!snapshot) return false

  const musicDataKey = getMusicDataKey(state, snapshot)
  if (!force && state.lastSentMusicDataKey === musicDataKey) return true

  try {
    const payload = await buildMusicDataPayload(state, ctx, snapshot)
    if (state.disposed || !isWsOpen(state)) return false

    // 组装期间可能已切歌：与预期曲目不一致时放弃发送
    const currentTrackKey = getTrackKey(state.latestSnapshot)
    const expectedKey = options.expectedTrackKey || getTrackKey(snapshot)
    if (expectedKey && currentTrackKey && currentTrackKey !== expectedKey) return false

    const sent = send(state, { type: 'MusicData', seq: nextSeq(state), payload })
    if (sent) state.lastSentMusicDataKey = musicDataKey
    return sent
  } catch {
    return false
  }
}
