# next-lyrics-bridge

EchoMusicNext 的灵动岛歌词桥接插件：把播放器中的歌词与播放状态通过 WebSocket 实时推送给外部歌词软件 [EchoMusic-Lyrics-WinIsland](https://github.com/xiaotian2333/EchoMusic-Lyrics-WinIsland)（Windows 灵动岛歌词），并接收对方的播放控制指令回控播放器。

本插件是 EchoMusic 版 [Lyrics-bridge](https://github.com/EchoMusic-org/Lyrics-bridge) 向 EchoMusicNext（Qt/QML 插件体系）的移植，**对接协议完全兼容**（见 [docs/接口文档.md](docs/接口文档.md)），可复用同一版本的 WinIsland 程序。

## 功能

- 实时推送曲目元数据、逐字歌词（含翻译/音译）、Base64 封面到 WinIsland
- 切歌方向判断（队列索引）、播放/暂停、用户 seek 同步（防回环）
- 收藏、音量、播放模式双向同步
- `/seek` 高频进度同步（10–1000ms，由服务端按需开启）
- 辅助进程管理：自动启动/终止 WinIsland（**仅 Windows**；exe 由 CI 打包进插件）
- 插件设置页：服务端地址、自动重连、自动启动辅助进程

## 与旧版（EchoMusic）的差异

| 项目 | 说明 |
| --- | --- |
| 插件体系 | `.echomod` 包 + `activate(ctx)/deactivate` 入口，能力声明 `process / webSocket / unrestrictedNetwork / kugouApi` |
| WebSocket | 走宿主 SDK 的出站 WebSocket 通道 `ctx.net.webSocket.connect`（宿主 0.1.10+，独立授权；[src/wsClient.mjs](src/wsClient.mjs) 仅做浏览器风格接口适配），服务端角色不变（WinIsland 仍是 `ws://127.0.0.1:17195` 的服务端） |
| 音量刻度 | Next 宿主音量 0..150（含增益）真实值直传，协议音量 0..300；连接与音量变化时通过 `set_volume` 的 `volume_max=150` 主动上报本端上限 |
| `upload_music_file` | v1 暂不实现：Next 插件 SDK 拿不到当前曲目的可播 URL 或本地文件路径；收到该命令时静默忽略 |
| `show_main_window` | Next 宿主无主窗口唤起接口，按协议语义回发命令由服务端拉起外部软件窗口 |
| 歌词逐字翻译 | 宿主只提供整行翻译/音译字符串，无逐字翻译数据，协议中的 `translated_characters` / `romanized_characters` 字段省略 |
| 高潮标记 | 宿主未把 `PlaybackService.climax` 暴露给插件（`player.snapshot` 无该字段），改经 `ctx.kugou.request('songClimax', { hash })` 重新查询（需 `kugouApi` 能力，非 32 位十六进制 hash 的曲目不查询）；协议 `Metadata.Marker` 只承载一段，多段取最早的一段。上游跟踪：[hoowhoami/EchoMusicNext#72](https://github.com/hoowhoami/EchoMusicNext/issues/72) |

## 安装

1. 从本仓库的 Release 下载 `next-lyrics-bridge.echomod`
2. EchoMusicNext → 插件管理 → 安装插件，选择下载的 `.echomod` 文件
3. Windows 上首次启动辅助进程会弹出授权确认（按 exe 内容 SHA-256 记忆授权）
4. 首次连接服务端会弹出"连接远端 WebSocket 服务"授权确认（宿主记忆授权，可在插件管理中撤销）
5. 在插件设置中确认服务端地址（默认 `ws://127.0.0.1:17195`）

非 Windows 平台：插件可作为纯客户端连接外部服务端（不会自动拉起辅助进程），与旧版行为一致。

## 开发

```bash
pnpm i          # 安装 esbuild（devDependency）
pnpm build      # esbuild 打包 src/main.mjs → dist/main.mjs
pnpm pack       # 构建 + 组装 dist/next-lyrics-bridge.echomod
node tools/selftest.mjs   # 协议桩端到端自测（Node，无宿主依赖）
node tools/stub-server.mjs 17195   # 独立运行协议桩，配合宿主联调
```

- 打包脚本 `scripts/pack.mjs` 为零依赖的确定性 ZIP（固定时间戳 + SHA-256 输出）
- 本机想打出含 exe 的完整包：`node scripts/pack.mjs --exe <WinIsland.exe 路径>`
- 自测不依赖 EchoMusicNext 宿主：`tools/sdk-shim-hook.mjs` 把虚拟模块 `echo:plugin-sdk` 映射为同语义替身，`ctx.net.webSocket.connect` Mock 包装 Node 内置 WebSocket，与协议桩全流程互测

## 发布

推送 `v*` 标签触发 CI（`.github/workflows/package.yml`）：

1. 通过 GitHub API 取 WinIsland 最新 release 版本
2. 下载对应架构的 `EchoMusic-Lyrics-WinIsland-<arch>.exe`
3. esbuild 构建 + 协议桩自测 + 组装 `.echomod`
4. 上传到 tag release

## 协议

对接协议见 [docs/接口文档.md](docs/接口文档.md) 与 [docs/高频进度同步协议.md](docs/高频进度同步协议.md)。

## License

与上游插件保持一致，仅供 EchoMusic 生态内使用。
