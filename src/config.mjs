// 插件私有配置（ctx.io KV）：serverUrl / autoReconnect / autoLaunch
import { awaitOperation } from 'echo:plugin-sdk'
import { DEFAULT_SERVER_URL } from './constants.mjs'
import { toText } from './utils.mjs'

export async function readConfig(ctx) {
  let storedServerUrl
  let autoReconnect
  try {
    storedServerUrl = await awaitOperation(ctx.io.readValue('serverUrl'))
  } catch {
    storedServerUrl = undefined
  }
  try {
    autoReconnect = await awaitOperation(ctx.io.readValue('autoReconnect'))
  } catch {
    autoReconnect = undefined
  }
  return {
    serverUrl: toText(storedServerUrl) || DEFAULT_SERVER_URL,
    autoReconnect: autoReconnect !== false,
  }
}

export async function readAutoLaunch(ctx) {
  try {
    return (await awaitOperation(ctx.io.readValue('autoLaunch'))) !== false
  } catch {
    return true
  }
}

export async function writeConfig(ctx, { serverUrl, autoReconnect, autoLaunch }) {
  await awaitOperation(ctx.io.writeValue('serverUrl', serverUrl))
  await awaitOperation(ctx.io.writeValue('autoReconnect', autoReconnect === true))
  await awaitOperation(ctx.io.writeValue('autoLaunch', autoLaunch === true))
}
