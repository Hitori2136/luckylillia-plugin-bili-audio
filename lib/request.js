export class UserVisibleError extends Error {}
export const usage = '用法：/提取音频 BV号 [P编号] [始时间 末时间]'

export function parseTimestamp(value, label) {
  const normalized = value.replaceAll('：', ':')
  if (!/^[0-9]{1,8}(?::[0-9]{1,2}){0,2}$/.test(normalized)) {
    throw new UserVisibleError(`${label}时间格式不正确，请使用非负整数秒、分:秒或时:分:秒，例如 ${label}00:30。`)
  }
  const parts = normalized.split(':').map(Number)
  if (parts.slice(1).some(n => n >= 60)) throw new UserVisibleError(`${label}时间的秒位（以及时:分:秒中的分位）须小于 60。`)
  return parts.reduce((total, n) => total * 60 + n, 0)
}

export function parseMediaRequest(text) {
  const raw = String(text || '').trim().replace(/^[!！/／]?\s*提取音频\s*/, '').trim()
  if (!raw || /https?:\/\/|www\.|b23\.tv|bilibili\.com/i.test(raw)) throw new UserVisibleError(usage)
  const bv = [...raw.matchAll(/(?<![0-9A-Za-z])BV[0-9A-Za-z]{10}(?![0-9A-Za-z])/g)]
  if (bv.length !== 1) throw new UserVisibleError(usage)
  const pages = [...raw.matchAll(/(?<!\S)P\s*([0-9]+)(?!\S)/gi)]
  if (pages.length > 1) throw new UserVisibleError('P编号只能指定一次。')
  const page = pages.length ? Number(pages[0][1]) : undefined
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) throw new UserVisibleError('P编号须为正整数。')
  const times = [...raw.matchAll(/(?<!\S)([始末])\s*([^\s始末]*)/g)]
  const values = {}
  for (const match of times) {
    const [, label, value] = match
    if (Object.hasOwn(values, label)) throw new UserVisibleError(`“${label}”时间只能指定一次。`)
    values[label] = parseTimestamp(value, label)
  }
  const range = times.length ? { start: values.始 || 0, end: values.末 } : undefined
  if (range?.end !== undefined && range.end <= range.start) throw new UserVisibleError('末时间必须大于始时间；未指定始时间时从 00:00 开始。')
  let cursor = 0, remainder = ''
  for (const match of [...bv, ...pages, ...times].sort((a, b) => a.index - b.index)) {
    if (match.index < cursor) throw new UserVisibleError(usage)
    remainder += raw.slice(cursor, match.index)
    cursor = match.index + match[0].length
  }
  remainder += raw.slice(cursor)
  if (remainder.trim()) throw new UserVisibleError(usage)
  return { bvid: bv[0][0], page, range }
}

export function cleanTitle(value) {
  return String(value || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'B站视频'
}
export function audioFilename(value, suffix = '.m4a') {
  let title = cleanTitle(value).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '') || 'B站视频'
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(title)) title = `_${title}`
  return title + suffix
}
export function formatDuration(seconds) {
  const n = Number.isFinite(Number(seconds)) ? Math.max(0, Math.round(Number(seconds))) : 0
  const h = Math.floor(n / 3600), m = Math.floor(n % 3600 / 60), s = n % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
export function selectPage(data, pageNumber = 1) {
  const pages = Array.isArray(data.pages) ? data.pages.filter(p => p && typeof p === 'object') : []
  const index = pages.findIndex((p, i) => Number(p.page || i + 1) === pageNumber)
  if (index === -1 && (pages.length || pageNumber !== 1)) throw new UserVisibleError(pages.length
    ? `该视频没有 P${pageNumber}，可选范围为 P1-P${pages.length}。` : `该视频没有 P${pageNumber}，无法提取该选集。`)
  const page = pages[index]
  const cid = Number(page?.cid || (pageNumber === 1 ? data.cid : 0))
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new UserVisibleError('B 站接口没有返回所选视频分P信息。')
  const duration = Number(page?.duration || data.duration || 0)
  return {
    cid, title: cleanTitle(data.title), pageTitle: page?.part ? cleanTitle(page.part) : `P${pageNumber}`,
    pageNumber, duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
  }
}

export function progressText(meta, range, pageSelected) {
  const lines = [`标题：${meta.title}`]
  if (pageSelected) lines.push(`选集：${meta.pageTitle}`)
  lines.push(`时长：${formatDuration(meta.duration)}`)
  if (range) lines.push(`已选取：${formatDuration(range.start)} 至 ${formatDuration(range.end)}`)
  return lines.join('\n')
}
