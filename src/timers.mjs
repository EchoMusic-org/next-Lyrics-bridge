// 基于 ctx.setTimer 的定时器封装。
// Next 宿主没有裸 setTimeout/setInterval，定时器以注册句柄（lease）形式管理：
// scope 停用/账号切换时宿主会自动回收，这里再提供显式取消。

// 启动定时器并把句柄记录到 state[field]，field 同时作为 state 字段名与注册 id 前缀
export function setTimer(ctx, state, field, intervalMs, repeat, callback) {
  cancelTimer(state, field)
  let lease = null
  try {
    lease = ctx.setTimer(field, intervalMs, repeat, callback)
  } catch {
    lease = null
  }
  if (lease) state[field] = lease
  return lease
}

export function cancelTimer(state, field) {
  const lease = state[field]
  if (lease) {
    try { lease.dispose() } catch { }
    state[field] = null
  }
}
