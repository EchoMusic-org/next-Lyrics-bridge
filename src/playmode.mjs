// 播放模式同步：协议字符串 ↔ Next PlaybackService::PlayMode 枚举
// 枚举定义（PlaybackService.h）：ListLoop=0, SingleLoop=1, Shuffle=2, Sequential=3
import { awaitOperation } from 'echo:plugin-sdk'
import { sendPluginCommand } from './websocket.mjs'

export const VALID_PLAY_MODES = ['sequential', 'list', 'random', 'single']

export const PLAY_MODE_TO_INT = {
  sequential: 3,
  list: 0,
  random: 2,
  single: 1,
}

const INT_TO_PLAY_MODE = {
  0: 'list',
  1: 'single',
  2: 'random',
  3: 'sequential',
}

export function normalizePlayMode(value) {
  return VALID_PLAY_MODES.includes(value) ? value : null
}

// 快照中的 playMode 枚举值 → 协议字符串
export function getPlayModeString(state) {
  const mode = Number(state.latestSnapshot?.playMode)
  return INT_TO_PLAY_MODE[mode] || 'list'
}

// 向服务端同步当前播放模式
export function sendPlayModeState(state, ctx, options = {}) {
  const mode = getPlayModeString(state)
  if (options.force !== true && state.lastSentPlayModeKey === mode) return true

  const sent = sendPluginCommand(state, 'set_play_mode', { mode })
  if (sent) state.lastSentPlayModeKey = mode
  return sent
}

// 服务端反向设置播放模式
export async function handleSetPlayMode(state, ctx, data) {
  const mode = normalizePlayMode(data?.mode)
  if (!mode) return

  state.lastSentPlayModeKey = mode

  try {
    await awaitOperation(ctx.player.control('mode', { value: PLAY_MODE_TO_INT[mode] }))
  } catch { }
}
