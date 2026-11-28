#!/usr/bin/env node
// 将构建产物组装为 .echomod 插件包（manifest.json + main.mjs + qml/** + 可选 bin/exe）。
// 使用无依赖的确定性 ZIP（store 存储 + 固定时间戳），本机验证与 CI 共用同一实现。
//
// 用法：
//   node scripts/pack.mjs                 # 需先执行 pnpm build 生成 dist/main.mjs
//   node scripts/pack.mjs --exe <path>    # 额外打入指定的 WinIsland exe
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DIST = join(ROOT, 'dist')
const OUTPUT = join(DIST, 'next-lyrics-bridge.echomod')

// 解析 --exe 参数
const exeArgIndex = process.argv.indexOf('--exe')
const exePath = exeArgIndex > 0 ? process.argv[exeArgIndex + 1] : null

// —— 确定性 ZIP 写入（store，无压缩） ——
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff]
  return (crc ^ -1) >>> 0
}

// 固定 DOS 时间戳（1980-01-01），保证同内容产出同包
const DOS_DATE = 0x0021 // ((1980-1980)<<9)|(1<<5)|1

function u16(view, offset, value) {
  view.setUint16(offset, value, true)
}
function u32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true)
}

function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const encoder = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const data = entry.data
    const crc = crc32(data)

    const local = new DataView(new ArrayBuffer(30 + nameBytes.length))
    u32(local, 0, 0x04034b50) // local file header signature
    u16(local, 4, 20) // version needed
    u16(local, 6, 0x0800) // flags: UTF-8 文件名
    u16(local, 8, 0) // method: store
    u16(local, 10, 0) // mod time
    u16(local, 12, DOS_DATE) // mod date
    u32(local, 14, crc)
    u32(local, 18, data.length) // compressed
    u32(local, 22, data.length) // uncompressed
    u16(local, 26, nameBytes.length)
    u16(local, 28, 0) // extra length
    new Uint8Array(local.buffer).set(nameBytes, 30)

    const central = new DataView(new ArrayBuffer(46 + nameBytes.length))
    u32(central, 0, 0x02014b50) // central directory header signature
    u16(central, 4, 20) // version made by
    u16(central, 6, 20) // version needed
    u16(central, 8, 0x0800) // flags
    u16(central, 10, 0) // method
    u16(central, 12, 0) // mod time
    u16(central, 14, DOS_DATE) // mod date
    u32(central, 16, crc)
    u32(central, 20, data.length)
    u32(central, 24, data.length)
    u16(central, 28, nameBytes.length)
    u16(central, 30, 0) // extra
    u16(central, 32, 0) // comment
    u16(central, 34, 0) // disk start
    u16(central, 36, 0) // internal attrs
    u32(central, 38, 0) // external attrs
    u32(central, 42, offset)
    new Uint8Array(central.buffer).set(nameBytes, 46)

    localParts.push(new Uint8Array(local.buffer), data)
    centralParts.push(new Uint8Array(central.buffer))
    offset += 30 + nameBytes.length + data.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new DataView(new ArrayBuffer(22))
  u32(eocd, 0, 0x06054b50) // EOCD signature
  u16(eocd, 4, 0) // disk
  u16(eocd, 6, 0) // comment disk
  u16(eocd, 8, entries.length)
  u16(eocd, 10, entries.length)
  u32(eocd, 12, centralSize)
  u32(eocd, 16, offset)
  u16(eocd, 20, 0)

  const total = offset + centralSize + 22
  const output = new Uint8Array(total)
  let written = 0
  for (const part of [...localParts, ...centralParts, new Uint8Array(eocd.buffer)]) {
    output.set(part, written)
    written += part.length
  }
  return output
}

// —— 收集包内文件 ——
function collectDirectory(directory, prefix) {
  const entries = []
  if (!existsSync(directory)) return entries
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) {
      entries.push(...collectDirectory(path, prefix ? `${prefix}/${name}` : name))
    } else {
      entries.push({ name: prefix ? `${prefix}/${name}` : name, data: readFileSync(path) })
    }
  }
  return entries
}

const entries = []

const manifestPath = join(ROOT, 'manifest.json')
if (!existsSync(manifestPath)) throw new Error('缺少 manifest.json')
// 发布态 manifest 的 distribution（{artifact, sha256}）由 CI 写回供插件商店使用，
// 但宿主会直接拒绝包含该字段的包内 manifest，打包时必须剥离
const manifestObject = JSON.parse(readFileSync(manifestPath, 'utf8'))
delete manifestObject.distribution
entries.push({
  name: 'manifest.json',
  data: Buffer.from(JSON.stringify(manifestObject, null, 2) + '\n', 'utf8'),
})

const mainPath = join(DIST, 'main.mjs')
if (!existsSync(mainPath)) throw new Error('缺少 dist/main.mjs，请先执行构建（pnpm build）')
entries.push({ name: 'main.mjs', data: readFileSync(mainPath) })

entries.push(...collectDirectory(join(ROOT, 'qml'), 'qml'))

// 可选的 WinIsland exe：优先 --exe 参数，其次本地 bin/ 目录（CI 会先下载到 dist/bin）
const exeCandidates = [
  exePath,
  join(DIST, 'bin', 'EchoMusic-Lyrics-WinIsland.exe'),
  join(ROOT, 'bin', 'EchoMusic-Lyrics-WinIsland.exe'),
].filter(Boolean)
const exeSource = exeCandidates.find(candidate => candidate && existsSync(candidate))
if (exeSource) {
  entries.push({ name: 'bin/EchoMusic-Lyrics-WinIsland.exe', data: readFileSync(exeSource) })
} else {
  console.warn('[pack] 未找到 EchoMusic-Lyrics-WinIsland.exe，包内不含辅助进程（本机调试可传 --exe <path>）')
}

mkdirSync(DIST, { recursive: true })
const zipBytes = buildZip(entries)
writeFileSync(OUTPUT, zipBytes)

const sha256 = createHash('sha256').update(zipBytes).digest('hex')
console.log(`[pack] 产物: ${OUTPUT} (${(zipBytes.length / 1024).toFixed(1)} KiB, ${entries.length} 个文件)`)
console.log(`[pack] SHA-256: ${sha256}`)
for (const entry of entries) {
  const size = (entry.data.length / 1024).toFixed(1)
  console.log(`[pack]   ${entry.name} (${size} KiB)`)
}
