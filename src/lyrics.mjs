// 歌词行格式转换：宿主 LyricModel 角色 → 协议行格式
//
// 宿主行结构（ctx.lyrics.onSnapshot 的 lines 数组元素）：
//   { lineText, startMs, durationMs, words, translation, romanization, filtered, wordTimed, ... }
//   words 元素：{ text, start_ms, duration_ms }（毫秒，绝对时间轴）
//
// 协议行结构：
//   { time_ms, text, characters?: [{s, e, t}], translated?, romanized? }
// 注：协议中的 translated_characters / romanized_characters 为可选扩展，
// 宿主只提供整行翻译与音译字符串，无逐字数据，因此省略。
export function buildLyrics(lines) {
  if (!Array.isArray(lines)) return []
  return lines.map(line => {
    const row = {
      time_ms: Math.max(0, Math.round(Number(line?.startMs) || 0)),
      text: String(line?.lineText ?? ''),
    }

    const characters = buildCharacters(line?.words)
    if (characters.length > 0) row.characters = characters

    const translated = String(line?.translation ?? '')
    if (translated) row.translated = translated

    const romanized = String(line?.romanization ?? '')
    if (romanized) row.romanized = romanized

    return row
  })
}

// words: [{text, start_ms, duration_ms}] → [{s, e, t}]
function buildCharacters(words) {
  if (!Array.isArray(words)) return []
  const result = []
  for (const word of words) {
    const start = Number(word?.start_ms)
    if (!Number.isFinite(start)) continue
    const duration = Number(word?.duration_ms)
    const end = Number.isFinite(duration) ? start + Math.max(0, duration) : start
    result.push({
      s: Math.round(start),
      e: Math.round(end),
      t: String(word?.text ?? ''),
    })
  }
  return result
}
