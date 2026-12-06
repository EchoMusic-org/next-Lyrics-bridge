// 运行时状态工厂：所有可变状态集中于此，便于 dispose 统一清理
export function createState() {
  return {
    // WebSocket 客户端实例（src/wsClient.mjs 的 WebSocketClient）
    ws: null,
    seekWs: null,
    // 定时器注册句柄（ctx.setTimer 返回，dispose 取消）
    pingLease: null,
    seekLease: null,
    reconnectLease: null,
    seekClearLease: null,
    connecting: false,
    seekConnecting: false,
    seekInterval: 0,
    seekSyncToken: 0,
    seq: 0,
    // 事件订阅注册句柄
    playerEventLeases: [],
    stateWatchLease: null,
    lyricLease: null,
    // 归一化快照（snapshot.mjs 维护）；歌词独立保存，不随快照事件重建
    latestSnapshot: null,
    lyric: null,
    lastLyricLinesRef: null,
    lyricDocSeq: 0,
    // 差分去重键
    lastTrackKey: '',
    lastTrackIdentity: null,
    watchTrackKey: '',
    lastSentMusicDataKey: '',
    lastSentFavoriteStateKey: '',
    lastSentVolumeKey: '',
    lastSentPlayModeKey: '',
    lastIsPlaying: false,
    lastPositionMs: 0,
    lastPositionTimestamp: 0,
    // 最近一次进度采样是否真实推进（宿主快照无 isAdvancing，由连续采样推导）
    lastIsAdvancing: true,
    lastServerSeekTriggered: false,
    // 当前曲目高潮片段的查询 { trackKey, segments }（segments 为 null 表示在途）；
    // 只保留最近一次查询，切歌时整体替换以丢弃在途结果。片段按最新曲目时长惰性换算，
    // climaxSyncedKey 记录最近一次比对过的标记键，变化时补发 MusicData
    climax: null,
    climaxSyncedKey: '',
    // 已启动的辅助进程（launch 结果：{ id, pid, ... }）
    helperProcesses: [],
    disposed: false,
    // 封面 base64 LRU 缓存
    coverBase64Cache: new Map(),
  }
}

export function nextSeq(state) {
  state.seq += 1
  return state.seq
}
