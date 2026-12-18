import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { UserVisibleError } from './request.js'

const API = 'https://api.bilibili.com'
const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8', 'Accept-Encoding': 'identity',
}
const blocked = new BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(address, prefix, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
blockedV6.addSubnet('2001:db8::', 32, 'ipv6')
blockedV6.addSubnet('2001::', 32, 'ipv6')

export function isPublicIP(address) {
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4')
  if (isIP(address) === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
  return false
}
export function isMediaURL(value) {
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443' || !host || host.includes('%')) return false
    if (isIP(host)) return isPublicIP(host)
    return /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host) && !/\.(?:localhost|local|internal)$/.test(host)
  } catch { return false }
}

export class BiliError extends Error {
  constructor(stage, { code, status, network = false } = {}) {
    super(`${stage}失败${status ? `（HTTP ${status}）` : code !== undefined ? `（code=${Number.isFinite(Number(code)) ? Number(code) : 'unknown'}）` : ''}`)
    this.stage = stage; this.code = code === undefined ? undefined : Number(code); this.status = status; this.network = network
  }
  get retryable() { return this.network || [403, 412].includes(this.status) || !this.status && [-352, -403, -412, 567].includes(this.code) }
}
export class DownloadError extends Error {
  constructor(message, { tooLarge = false, timedOut = false } = {}) { super(message); this.tooLarge = tooLarge; this.timedOut = timedOut }
}
export function userError(error) {
  if (error instanceof UserVisibleError) return error
  if (error instanceof DownloadError) return new UserVisibleError(error.tooLarge
    ? '视频源文件超过 max_audio_mb 上限，已停止下载。' : error.timedOut ? '下载超时，请稍后重试。' : '视频源文件下载失败，请稍后重试。')
  if (error instanceof BiliError) {
    if ([-10403, 87008].includes(error.code)) return new UserVisibleError('该视频在当前地区不可用（地区限制），请配置国内出口的代理后重试。')
    if (error.network) return new UserVisibleError(`B 站${error.stage}时连接失败，请检查服务器网络或代理配置。`)
    if (error.retryable) return new UserVisibleError('B 站拒绝了请求，请稍后重试。')
    if (error.status) return new UserVisibleError(`B 站${error.stage}失败（HTTP ${error.status}）。`)
    if ([-404, 62002, 62004, 62012].includes(error.code)) return new UserVisibleError('视频不存在、已删除或当前不可见。')
    if (Number.isFinite(error.code)) return new UserVisibleError(`B 站接口返回错误（code=${error.code}），请稍后重试。`)
    return new UserVisibleError(`B 站${error.stage}失败，详情请查看插件日志。`)
  }
  return new UserVisibleError('下载失败，请检查网络和代理配置。')
}

export function parsePlayInfo(data) {
  if (!Array.isArray(data.durl) || !data.durl.length) throw new BiliError('获取播放地址')
  const segments = new Map()
  for (const [index, item] of data.durl.entries()) {
    if (!item || typeof item !== 'object') throw new BiliError('获取播放地址')
    const order = Number(item.order ?? index + 1)
    if (!Number.isInteger(order) || order < 1 || order > data.durl.length || segments.has(order)) throw new BiliError('获取播放地址')
    const urls = []
    for (let url of [item.url, ...(Array.isArray(item.backup_url) ? item.backup_url : [])]) {
      if (typeof url !== 'string') continue
      url = url.trim().replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://')
      if (isMediaURL(url) && !urls.includes(url)) urls.push(url)
    }
    if (!urls.length) throw new BiliError('获取播放地址')
    const size = Number(item.size)
    segments.set(order, { urls, size: Number.isSafeInteger(size) && size > 0 ? size : undefined })
  }
  return [...segments.entries()].sort(([a], [b]) => a - b).map(([, value]) => value)
}

async function limitedJSON(response) {
  if (Number(response.headers.get('content-length')) > 1024 * 1024) { await response.body?.cancel(); throw new Error('响应过大') }
  const chunks = []; let size = 0
  for await (const value of response.body || []) {
    size += value.byteLength
    if (size > 1024 * 1024) throw new Error('响应过大')
    chunks.push(Buffer.from(value))
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

export class BiliClient {
  constructor(ctx, config, signal) {
    this.ctx = ctx; this.config = config; this.signal = signal
    this.cache = new Map(); this.buvid = {}; this.logger = ctx.logger('bili-audio')
    this.http = ctx.http.extend({ timeout: config.timeout_seconds * 1000, proxyAgent: config.proxy || '' })
  }
  async destination(url, media) {
    if (!media) {
      const target = new URL(url)
      if (target.origin !== API || target.username || target.password) throw new BiliError('接口地址校验')
      return
    }
    if (!isMediaURL(url)) throw new DownloadError('CDN 地址未通过校验')
    const viaProxy = this.config.proxy && this.ctx.http.proxy(url, { proxyAgent: this.config.proxy })
    if (!viaProxy) {
      const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
      const addresses = await lookup(host, { all: true })
      if (!addresses.length || addresses.some(({ address }) => !isPublicIP(address))) throw new DownloadError('CDN 解析到非公网地址')
    }
  }
  async fetch(url, { media = false, deadline, cookie = false } = {}) {
    this.signal.throwIfAborted()
    if (this.config.proxy && !this.ctx.http.proxy(url, { proxyAgent: this.config.proxy })) throw new UserVisibleError('已配置 B站请求代理，请先启用幸运莉莉娅内置的「代理」插件。')
    const timeout = deadline ? deadline - performance.now() : this.config.timeout_seconds * 1000
    if (timeout <= 0) throw new DownloadError('下载超时', { timedOut: true })
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(Math.max(1, Math.ceil(timeout)))])
    for (let redirects = 0; redirects <= 5; redirects++) {
      signal.throwIfAborted()
      await this.destination(url, media)
      const requestHeaders = { ...headers }
      if (cookie && Object.keys(this.buvid).length) requestHeaders.Cookie = Object.entries(this.buvid).map(([key, value]) => `${key}=${value}`).join('; ')
      const response = await this.http.fetch(url, { headers: requestHeaders, redirect: 'manual', signal }, { timeout: Math.max(1, Math.ceil(timeout)) })
      if (![301, 302, 303, 307, 308].includes(response.status)) return response
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw new Error('重定向缺少地址')
      url = new URL(location, url).href
    }
    throw new Error('重定向次数过多')
  }
  async json(path, params, stage, cookie = true) {
    const url = new URL(path, API)
    for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, value)
    let response
    try { response = await this.fetch(url.href, { cookie }) }
    catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof UserVisibleError || error instanceof BiliError) throw error
      throw new BiliError(stage, { network: true })
    }
    if (!response.ok) { await response.body?.cancel(); throw new BiliError(stage, { status: response.status }) }
    let payload
    try { payload = await limitedJSON(response) } catch { this.signal.throwIfAborted(); throw new BiliError(stage) }
    if (!payload || typeof payload !== 'object' || ![0, '0'].includes(payload.code)) throw new BiliError(stage, { code: payload?.code })
    return payload.data && typeof payload.data === 'object' ? payload.data : {}
  }
  async fingerprint(refresh = false) {
    if (!refresh && Object.keys(this.buvid).length) return
    try {
      const data = await this.json('/x/frontend/finger/spi', {}, '获取设备指纹', false)
      const values = {}
      for (const [key, name] of [['b_3', 'buvid3'], ['b_4', 'buvid4']]) if (typeof data[key] === 'string' && /^[\w-]{1,200}$/.test(data[key])) values[name] = data[key]
      this.buvid = values
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof UserVisibleError) throw error
      this.logger.debug('设备指纹获取失败，继续匿名请求')
    }
  }
  async request(path, params, stage) {
    let refresh = false
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.fingerprint(refresh)
      try { return await this.json(path, params, stage) }
      catch (error) {
        if (!(error instanceof BiliError) || !error.retryable || attempt) throw error
        refresh = !error.network && !error.status
        await delay(1500, undefined, { signal: this.signal })
      }
    }
  }
  async view(bvid) {
    const cached = this.cache.get(bvid)
    if (cached && cached.until > performance.now()) return cached.data
    const data = await this.request('/x/web-interface/view', { bvid }, '获取视频信息')
    this.cache.set(bvid, { data, until: performance.now() + 300000 })
    while (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value)
    return data
  }
  async play(bvid, cid) {
    const data = await this.request('/x/player/playurl', { bvid, cid, qn: 16, type: 'mp4', platform: 'html5' }, '获取播放地址')
    return parsePlayInfo(data)
  }
  async downloadOne(url, dest, budget, expected, deadline) {
    const part = dest + '.part'
    let file, response, written = 0
    try {
      response = await this.fetch(url, { media: true, deadline })
      if (response.status !== 200 || /^(?:text\/|application\/json)/i.test(response.headers.get('content-type') || '')) throw new DownloadError('CDN 未返回媒体文件')
      const size = Number(response.headers.get('content-length')) || 0
      if (size > budget) throw new DownloadError('源文件超过大小上限', { tooLarge: true })
      file = await open(part, 'w')
      for await (const value of response.body || []) {
        this.signal.throwIfAborted()
        written += value.byteLength
        if (written > budget) throw new DownloadError('源文件超过大小上限', { tooLarge: true })
        if (performance.now() >= deadline) throw new DownloadError('下载超时', { timedOut: true })
        await file.writeFile(value)
      }
      if (!written || size && written !== size || expected && written !== expected) throw new DownloadError('下载的文件大小与分段信息不符')
      await file.close(); file = undefined
      await rename(part, dest)
      return written
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof UserVisibleError || error instanceof DownloadError) throw error
      throw new DownloadError('视频源文件下载中断', { timedOut: performance.now() >= deadline || error.name === 'TimeoutError' })
    } finally {
      await file?.close().catch(() => {})
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {})
      await rm(part, { force: true }).catch(() => {})
    }
  }
  async downloadSegments(segments, directory, deadline) {
    let budget = this.config.max_audio_mb * 1024 * 1024
    if (segments.reduce((sum, part) => sum + (part.size || 0), 0) > budget) throw new DownloadError('源文件超过大小上限', { tooLarge: true })
    const paths = []
    for (const [index, segment] of segments.entries()) {
      const dest = join(directory, `source_${index + 1}.mp4`)
      let lastError, success = false
      for (const url of segment.urls) {
        try {
          const written = await this.downloadOne(url, dest, budget, segment.size, deadline)
          budget -= written; success = true; break
        } catch (error) {
          if (!(error instanceof DownloadError) || error.tooLarge || error.timedOut) throw error
          lastError = error
        }
      }
      if (!success) throw lastError || new DownloadError('没有可用的播放地址')
      paths.push(dest)
    }
    return paths
  }
  async download(bvid, cid, directory) {
    const deadline = performance.now() + Math.max(this.config.timeout_seconds, 120) * 1000
    for (let attempt = 0; attempt < 2; attempt++) {
      const segments = await this.play(bvid, cid)
      try { return await this.downloadSegments(segments, directory, deadline) }
      catch (error) {
        if (!(error instanceof DownloadError) || error.tooLarge || error.timedOut || attempt) throw error
      }
    }
  }
}
