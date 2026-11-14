// 音量同步：Next 宿主音量 0..150（含增益），协议音量 0..100，线性比例往返映射
import { awaitOperation } from 'echo:plugin-sdk'
import { NEXT_VOLUME_MAX, PROTOCOL_VOLUME_MAX } from './constants.mjs'
import { sendPluginCommand } from './websocket.mjs'

const VOLUME_SCALE = NEXT_VOLUME_MAX / PROTOCOL_VOLUME_MAX

function round3(value) {
  return Math.round(value * 1000) / 1000
}

// 协议音量（0..100）→ 宿主音量（0..150）
export function protocolToNextVolume(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return round3(Math.min(PROTOCOL_VOLUME_MAX, Math.max(0, number)) * VOLUME_SCALE)
}

// 宿主音量（0..150）→ 协议音量（0..100）
export function nextToProtocolVolume(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return round3(Math.min(NEXT_VOLUME_MAX, Math.max(0, number)) / VOLUME_SCALE)
}

// 向服务端同步当前音量（连接建立时 force，状态变化时去重）
export function sendVolumeState(state, ctx, options = {}) {
  const volume = nextToProtocolVolume(state.latestSnapshot?.volume)
  if (volume == null) return false

  const volumeKey = volume.toFixed(3)
  if (options.force !== true && state.lastSentVolumeKey === volumeKey) return true

  const sent = sendPluginCommand(state, 'set_volume', { volume })
  if (sent) state.lastSentVolumeKey = volumeKey
  return sent
}

// 服务端反向设置音量
export async function handleSetVolume(state, ctx, data) {
  const volume = Number(data?.volume)
  if (!Number.isFinite(volume)) return

  state.lastSentVolumeKey = round3(Math.min(PROTOCOL_VOLUME_MAX, Math.max(0, volume))).toFixed(3)

  try {
    // 设置失败时保持静默，避免服务端误判协议失败
    await awaitOperation(ctx.player.setVolume(protocolToNextVolume(volume)))
  } catch { }
}
