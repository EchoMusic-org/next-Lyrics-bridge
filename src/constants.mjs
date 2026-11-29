// 协议与运行时常量（与旧版 Lyrics-bridge 保持一致的阈值）
export const DEFAULT_SERVER_URL = 'ws://127.0.0.1:17195'
export const SEEK_PATH = '/seek'
export const COVER_SIZE = 400
export const COVER_TIMEOUT_MS = 5000
export const MAX_COVER_BYTES = 4 * 1024 * 1024
export const MAX_COVER_CACHE_SIZE = 20
export const SEEK_THRESHOLD_MS = 2000
export const MIN_SEEK_SYNC_INTERVAL_MS = 10
export const MAX_SEEK_SYNC_INTERVAL_MS = 1000
export const PING_INTERVAL_MS = 10000
export const TOAST_DURATION_MS = 4000
export const SEEK_MARK_CLEAR_DELAY_MS = 1500
export const RECONNECT_DELAY_MS = 5000

// 插件身份（软件信息命令回复用，与 manifest.json 保持一致）
export const PLUGIN_NAME = '灵动岛歌词'
export const PLUGIN_VERSION = '1.3.1'
export const PLUGIN_AUTHOR = 'xiaotian2333'

// 宿主出站 WS 单消息字节上限
// 宿主默认 1MiB（PluginWebSocketLimits）；宿主 f8bd6a1 起支持 connect 选项
// maxMessageBytes/maxBufferedBytes 显式声明。旧宿主把未知选项判为 InvalidArgument，
// 插件侧探测回退后按默认 1MiB 对待（issue #66 适配）
export const WS_HOST_DEFAULT_MESSAGE_BYTES = 1024 * 1024
// 主连接声明的上限：4MiB 封面原图 → base64 约 5.5MB，叠加全量逐字歌词后 8MiB 内可容纳；
// 缓冲声明 16MiB，允许两条大 MusicData 并发在途而不触发 Backpressure 背压拆连
// （缓冲只是背压闸门，宿主不按声明预分配内存）
export const WS_DECLARED_MESSAGE_BYTES = 8 * 1024 * 1024
export const WS_DECLARED_BUFFERED_BYTES = 16 * 1024 * 1024

// 宿主侧限制与差异
// Next 音量为 0..150（含增益）；协议音量为 0..300（WinIsland 绝对上限），
// 本端上限随 set_volume 的 volume_max 字段主动上报，音量值不再做缩放映射
export const NEXT_VOLUME_MAX = 150
export const PROTOCOL_VOLUME_MAX = 300

// 包内辅助进程路径（仅 Windows 构建存在）
export const PROCESS_EXECUTABLE = 'bin/EchoMusic-Lyrics-WinIsland.exe'
export const PROCESS_CWD = 'bin'
