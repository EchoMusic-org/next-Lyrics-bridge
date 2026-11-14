// 模拟 EchoMusic-Lyrics-WinIsland 服务端的协议桩（Node，无第三方依赖）。
// 支持主连接（/）与 /seek 高频同步连接，用于本机自测：
//   node tools/stub-server.mjs [port]
// 也可作为模块被 tools/selftest.mjs 导入使用。
import { createHash } from 'node:crypto'
import net from 'node:net'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function acceptKey(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

// 服务端帧不加掩码（RFC 6455）
function encodeServerFrame(opcode, payload) {
  const length = payload.length
  let extended = 0
  if (length > 125 && length < 65536) extended = 2
  else if (length >= 65536) extended = 8

  const header = Buffer.alloc(2 + extended)
  header[0] = 0x80 | (opcode & 0x0f)
  if (extended === 0) {
    header[1] = length
  } else if (extended === 2) {
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

// 服务端视角的 WS 连接：解析客户端（带掩码）帧，自动 ping→pong
export class StubWsConnection {
  constructor(socket, path, { onMessage, onClose } = {}) {
    this.socket = socket
    this.path = path
    this.buffer = Buffer.alloc(0)
    this.fragOpcode = -1
    this.fragParts = []
    this.closed = false
    this.onMessage = onMessage
    this.onClose = onClose
    socket.setNoDelay(true)
    socket.on('data', chunk => this._onData(chunk))
    socket.on('close', () => this._end())
    socket.on('error', () => this._end())
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const frame = this._parseFrame()
      if (!frame) return
      switch (frame.opcode) {
        case 0x9: // ping → pong
          this.send(0xa, frame.payload)
          break
        case 0xa:
        case 0x2:
          break
        case 0x8: // close
          this.send(0x8, frame.payload)
          this._end()
          return
        case 0x0:
        case 0x1:
          this._handleData(frame)
          break
        default:
          break
      }
    }
  }

  _parseFrame() {
    const buffer = this.buffer
    if (buffer.length < 2) return null
    const fin = (buffer[0] & 0x80) !== 0
    const opcode = buffer[0] & 0x0f
    const masked = (buffer[1] & 0x80) !== 0
    let length = buffer[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < offset + 2) return null
      length = buffer.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buffer.length < offset + 8) return null
      length = Number(buffer.readBigUInt64BE(offset))
      offset += 8
    }
    if (masked) {
      if (buffer.length < offset + 4) return null
      offset += 4
    }
    if (buffer.length < offset + length) return null

    const payload = buffer.subarray(offset, offset + length)
    if (masked) {
      const maskKey = buffer.subarray(offset - 4, offset)
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]
    }
    this.buffer = buffer.subarray(offset + length)
    return { fin, opcode, payload }
  }

  _handleData(frame) {
    if (frame.opcode !== 0x0) {
      if (frame.fin) {
        this._deliver(frame.opcode, frame.payload)
        return
      }
      this.fragOpcode = frame.opcode
      this.fragParts = [frame.payload]
      return
    }
    if (this.fragOpcode < 0) return
    this.fragParts.push(frame.payload)
    if (!frame.fin) return
    const payload = Buffer.concat(this.fragParts)
    const opcode = this.fragOpcode
    this.fragParts = []
    this.fragOpcode = -1
    this._deliver(opcode, payload)
  }

  _deliver(opcode, payload) {
    if (opcode !== 0x1 || !this.onMessage) return
    try {
      this.onMessage(payload.toString('utf8'))
    } catch (error) {
      console.error('[stub] onMessage 异常', error)
    }
  }

  send(opcode, payload = Buffer.alloc(0)) {
    if (this.closed) return
    try {
      this.socket.write(encodeServerFrame(opcode, payload))
    } catch {
      this._end()
    }
  }

  sendText(text) {
    this.send(0x1, Buffer.from(String(text), 'utf8'))
  }

  // 以服务端身份下发命令
  sendCommand(action, data = {}) {
    this.sendText(JSON.stringify({ type: 'command', source: 'server', payload: { action, data } }))
  }

  // 服务端 → 客户端的 ping（协议允许服务端探测）
  ping() {
    this.send(0x9, Buffer.alloc(0))
  }

  close() {
    this.send(0x8, Buffer.alloc(0))
    this._end()
  }

  _end() {
    if (this.closed) return
    this.closed = true
    try { this.socket.destroy() } catch { }
    if (this.onClose) this.onClose()
  }
}

// 桩服务端：按路径区分主连接与 /seek 连接
export class StubWinIsland extends net.Server {
  constructor({ log = () => { } } = {}) {
    super()
    this.log = log
    this.port = 0
    this.mainConnections = []
    this.seekConnections = []
    // 主连接累计计数（连接会关闭重开，用总数判断"新连接已建立"）
    this.totalMainConnections = 0
    // 收到的消息：{ kind: 'main'|'seek', message }
    this.received = []
    this.onMainConnection = null
    this.on('connection', socket => this._handleUpgrade(socket))
  }

  listen(port = 0) {
    return new Promise(resolve => {
      super.listen(port, '127.0.0.1', () => {
        this.port = this.address().port
        resolve(this.port)
      })
    })
  }

  shutdown() {
    return new Promise(resolve => {
      for (const conn of [...this.mainConnections, ...this.seekConnections]) {
        try { conn.socket.destroy() } catch { }
      }
      this.mainConnections = []
      this.seekConnections = []
      super.close(() => resolve())
    })
  }

  // 等待出现满足条件的消息（含超时）
  async waitMessage(predicate, timeoutMs = 5000, since = 0) {
    const deadline = Date.now() + timeoutMs
    let index = since
    for (;;) {
      while (index < this.received.length) {
        const entry = this.received[index]
        if (predicate(entry)) return { entry, nextIndex: index + 1 }
        index++
      }
      if (Date.now() > deadline) {
        throw new Error(`等待消息超时（${timeoutMs}ms），已收到 ${this.received.length - since} 条`)
      }
      await sleep(25)
    }
  }

  // 等待主连接建立
  async waitMainConnection(timeoutMs = 5000, sinceTotal = 0) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.totalMainConnections > sinceTotal) {
        return this.mainConnections[this.mainConnections.length - 1]
      }
      if (Date.now() > deadline) throw new Error(`等待主连接超时（${timeoutMs}ms）`)
      await sleep(25)
    }
  }

  // 等待 /seek 连接建立
  async waitSeekConnection(timeoutMs = 5000, sinceCount = 0) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.seekConnections.length > sinceCount) return this.seekConnections[sinceCount]
      if (Date.now() > deadline) throw new Error(`等待 /seek 连接超时（${timeoutMs}ms）`)
      await sleep(25)
    }
  }

  _handleUpgrade(socket) {
    let header = Buffer.alloc(0)
    const onData = chunk => {
      header = Buffer.concat([header, chunk])
      const end = header.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.removeListener('data', onData)

      const head = header.subarray(0, end).toString('latin1')
      const rest = header.subarray(end + 4)
      const requestLine = head.split('\r\n', 1)[0] || ''
      const path = requestLine.split(' ')[1] || '/'
      const keyMatch = /^sec-websocket-key:\s*(.+)$/im.exec(head)
      const key = keyMatch ? keyMatch[1].trim() : ''

      // 非 WebSocket 升级请求直接拒绝
      if (!key || !/upgrade/i.test(head)) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
      )

      const kind = path === '/seek' ? 'seek' : 'main'
      const connection = new StubWsConnection(socket, path, {
        onMessage: text => {
          this.log(`[${kind}] ▶ ${text.length > 240 ? `${text.slice(0, 240)}…` : text}`)
          this.received.push({ kind, message: text, at: Date.now() })
        },
        onClose: () => {
          const list = kind === 'seek' ? this.seekConnections : this.mainConnections
          const index = list.indexOf(connection)
          if (index >= 0) list.splice(index, 1)
          this.log(`[${kind}] 连接关闭`)
        },
      })
      // 处理升级请求同包到达的初始数据
      if (rest.length > 0) connection.socket.emit('data', rest)

      const list = kind === 'seek' ? this.seekConnections : this.mainConnections
      list.push(connection)
      if (kind === 'main') this.totalMainConnections += 1
      this.log(`[${kind}] 连接建立 path=${path}`)
      if (kind === 'main' && this.onMainConnection) this.onMainConnection(connection)
    }
    socket.on('data', onData)
  }
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// 直接运行：启动一个只读协议桩，打印收到的消息
if (process.argv[1] && process.argv[1].endsWith('stub-server.mjs')) {
  const port = Number(process.argv[2]) || 17195
  const stub = new StubWinIsland({ log: message => console.log(message) })
  stub.onMainConnection = connection => {
    // 连接建立后下发一条演示命令（回放控制）
    setTimeout(() => connection.sendCommand('get_software_info'), 300)
  }
  stub.listen(port).then(actual => {
    console.log(`[stub] WinIsland 协议桩已启动: ws://127.0.0.1:${actual}（Ctrl+C 退出）`)
  })
}
