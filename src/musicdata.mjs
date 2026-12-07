// MusicData 消息组装与去重发送
import { getClimaxMarker, getClimaxMarkerKey } from './climax.mjs'
import { getCoverBase64 } from './cover.mjs'
import { buildLyrics } from './lyrics.mjs'
import { nextSeq } from './state.mjs'
import { getPlayModeString } from './playmode.mjs'
import { getTrackArtists, getTrackKey, getTrackProtocolId } from './track.mjs'
import { toText } from './utils.mjs'
import { isWsOpen, send } from './websocket.mjs'

// 发送前按 UTF-8 估算长度做降级判定：生效上限取 state.ws.messageBytesLimit
// （声明 8MiB 的主连接为声明值，/seek 等未声明连接为宿主默认 1MiB），
// 上限 × MUSICDATA_SAFE_RATIO 留出帧与转义余量；超限时降级为无封面重发——
// 标题/歌手/歌词优先，封面可牺牲
export const MUSICDATA_SAFE_RATIO = 0.9

// UTF-8 字节数估算：封面 base64 为纯 ASCII 可精确计量；
// 中文按 3 字节计，代理对（emoji）按 2×3 估算偏保守，不会低估
function utf8Length(text) {
  let bytes = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3
  }
  return bytes
}

// 组装 MusicData 负载：Metadata + lyrics（歌词取自 state.lyric，见 snapshot.mjs）
export async function buildMusicDataPayload(state, ctx, snapshot, options = {}) {
  const includeCover = options.includeCover !== false
  const track = snapshot?.track || {}
  const artists = getTrackArtists(snapshot)
  const artistText = artists.length > 0 ? artists.join('、') : toText(snapshot?.artist || track.artist)
  const coverBase64 = includeCover ? await getCoverBase64(state, ctx, snapshot) : ''

  const lyric = state.lyric || {}
  const lines = Array.isArray(lyric.lines) ? lyric.lines : []

  const metadata = {
    id: getTrackProtocolId(snapshot),
    title: toText(snapshot?.title || track.title),
    artist: artistText,
    artists,
    cover_base64: coverBase64,
    is_favorite: snapshot?.favorite === true,
    play_mode: getPlayModeString(state),
  }
  // 没有高潮标记时整个字段都不下发
  const marker = getClimaxMarker(ctx, snapshot)
  if (marker) metadata.Marker = marker

  return {
    Metadata: metadata,
    lyrics: buildLyrics(lines),
  }
}

// MusicData 去重键：曲目身份 + 歌词文档序号 + 行数 + 收藏 + 播放模式 + 高潮标记
export function getMusicDataKey(state, snapshot, ctx) {
  const trackKey = getTrackKey(snapshot)
  const lyric = state.lyric || {}
  const lineCount = Array.isArray(lyric.lines) ? lyric.lines.length : 0
  return `${trackKey}:${Number(lyric.revision) || 0}:${lineCount}:${snapshot?.favorite === true ? 'fav' : 'normal'}:${getPlayModeString(state)}:${getClimaxMarkerKey(ctx, snapshot)}`
}

// 生效单消息上限对应的安全阈值：wsClient 构造时写入声明值或宿主默认 1MiB，
// 写入值即生效上限，直接按比例留余量
function getSafeBytesLimit(state) {
  return Math.floor(Number(state.ws.messageBytesLimit) * MUSICDATA_SAFE_RATIO)
}

export async function sendMusicData(state, ctx, options = {}) {
  const force = options.force === true

  if (state.disposed || !isWsOpen(state)) return false

  let snapshot = state.latestSnapshot
  if (!snapshot) return false

  const musicDataKey = getMusicDataKey(state, snapshot, ctx)
  if (!force && state.lastSentMusicDataKey === musicDataKey) return true

  try {
    const payload = await buildMusicDataPayload(state, ctx, snapshot)
    if (state.disposed || !isWsOpen(state)) return false

    // 组装期间可能已切歌：与预期曲目不一致时放弃发送
    const currentTrackKey = getTrackKey(state.latestSnapshot)
    const expectedKey = options.expectedTrackKey || getTrackKey(snapshot)
    if (expectedKey && currentTrackKey && currentTrackKey !== expectedKey) return false

    const message = { type: 'MusicData', seq: nextSeq(state), payload }
    // 超出生效单消息上限：降级为无封面重发，牺牲封面保住标题/歌手/歌词
    if (utf8Length(JSON.stringify(message)) > getSafeBytesLimit(state) && payload.Metadata.cover_base64) {
      try {
        console.warn('[lyrics-bridge] MusicData 含封面超出宿主单消息上限，已降级为无封面重发')
      } catch { }
      message.payload = await buildMusicDataPayload(state, ctx, snapshot, { includeCover: false })
    }

    const sent = send(state, message)
    if (sent) state.lastSentMusicDataKey = musicDataKey
    return sent
  } catch {
    return false
  }
}
