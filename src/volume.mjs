// 音量同步：Next 宿主音量 0..150（含增益）真实值直传，协议上限 300，
// 本端上限通过 set_volume 的 volume_max 主动上报（服务端默认 100，钳到 [100, 300]）
import { awaitOperation } from 'echo:plugin-sdk'
import { NEXT_VOLUME_MAX, PROTOCOL_VOLUME_MAX } from './constants.mjs'
import { sendPluginCommand } from './websocket.mjs'

function round3(value) {
  return Math.round(value * 1000) / 1000
}

// 宿主音量归一化：钳到 [0, NEXT_VOLUME_MAX]，超过 3 位小数四舍五入
export function normalizeHostVolume(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return round3(Math.min(NEXT_VOLUME_MAX, Math.max(0, number)))
}

// 向服务端同步当前音量（连接建立时 force，状态变化时去重）
export function sendVolumeState(state, ctx, options = {}) {
  const volume = normalizeHostVolume(state.latestSnapshot?.volume)
  if (volume == null) return false

  const volumeKey = volume.toFixed(3)
  if (options.force !== true && state.lastSentVolumeKey === volumeKey) return true

  // 上报上限取本端上限与协议绝对上限的较小值；服务端会再次钳到 [100, 300]
  const sent = sendPluginCommand(state, 'set_volume', {
    volume,
    volume_max: Math.min(NEXT_VOLUME_MAX, PROTOCOL_VOLUME_MAX),
  })
  if (sent) state.lastSentVolumeKey = volumeKey
  return sent
}

// 服务端反向设置音量：服务端已按本端上报的 volume_max 裁剪，归一化后直接应用
export async function handleSetVolume(state, ctx, data) {
  const volume = normalizeHostVolume(data?.volume)
  if (volume == null) return

  state.lastSentVolumeKey = volume.toFixed(3)

  try {
    // 设置失败时保持静默，避免服务端误判协议失败
    await awaitOperation(ctx.player.setVolume(volume))
  } catch { }
}
