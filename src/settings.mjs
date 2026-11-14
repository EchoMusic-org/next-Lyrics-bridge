// 设置页注册与设置相关命令
// 页面组件为 qml/SettingsPage.qml（宿主注入 plugin: EchoPluginContext），
// 页面通过 plugin.executeCommand 与本模块通信，配置持久化在 ctx.io KV。
import { DEFAULT_SERVER_URL } from './constants.mjs'
import { readAutoLaunch, readConfig, writeConfig } from './config.mjs'
import { toText } from './utils.mjs'
import { connect, disconnect, isWsOpen, sendPluginCommand } from './websocket.mjs'

export function defineSettings(ctx, state) {
  try {
    ctx.ui.registerSettings('qml/SettingsPage.qml')
  } catch {
    // 注册失败不影响插件其它功能
  }

  // 读取当前配置（设置页打开时加载）
  ctx.registerCommand('bridge-get-settings', async () => {
    const config = await readConfig(ctx)
    const autoLaunch = await readAutoLaunch(ctx)
    return {
      serverUrl: config.serverUrl,
      autoReconnect: config.autoReconnect,
      autoLaunch,
    }
  })

  // 保存配置并重连
  ctx.registerCommand('bridge-save-settings', async args => {
    const nextServerUrl = toText(args?.serverUrl) || DEFAULT_SERVER_URL
    await writeConfig(ctx, {
      serverUrl: nextServerUrl,
      autoReconnect: args?.autoReconnect !== false,
      autoLaunch: args?.autoLaunch !== false,
    })

    disconnect(state)
    await connect(state, ctx)

    void ctx.toast.success('EchoMusic-Lyrics-WinIsland 设置已保存')
    return {}
  })

  // 打开灵动岛设置（转发协议命令）
  ctx.registerCommand('bridge-open-island-settings', () => {
    if (!isWsOpen(state)) {
      void ctx.toast.warning('未连接灵动岛，无法打开设置')
      return {}
    }
    if (sendPluginCommand(state, 'open_settings')) {
      void ctx.toast.success('已打开灵动岛设置')
    } else {
      void ctx.toast.warning('未连接灵动岛，无法打开设置')
    }
    return {}
  })
}
