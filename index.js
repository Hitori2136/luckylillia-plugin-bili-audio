import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { h } from '@luckylillia-dev/plugin-sdk'
import { Config, defaults } from './lib/config.js'
import { parseMediaRequest, selectPage, progressText, formatDuration, audioFilename, UserVisibleError } from './lib/request.js'
import { BiliClient, userError } from './lib/bili-api.js'
import { prepareAudio } from './lib/audio.js'
import { Semaphore, QueueTimeoutError } from './lib/semaphore.js'

export { Config }
export const name = 'bili-audio'
export const inject = ['bots', 'commands', 'http', 'ffmpeg', 'timer']

export function apply(ctx, rawConfig) {
  const config = { ...defaults, ...rawConfig }
  const controller = new AbortController(), { signal } = controller
  const client = new BiliClient(ctx, config, signal)
  const semaphore = new Semaphore(config.max_concurrent)
  const logger = ctx.logger(name)
  const cooldowns = new Map(), directories = new Set(), tasks = new Set()
  const key = session => JSON.stringify([session.bot.sid, session.userId || session.channelId || 'unknown'])
  function remaining(session) {
    const now = performance.now()
    if (cooldowns.size > 512) for (const [id, until] of cooldowns) if (until <= now) cooldowns.delete(id)
    const id = key(session), wait = (cooldowns.get(id) || 0) - now
    if (wait <= 0) cooldowns.delete(id)
    return Math.max(0, Math.ceil(wait / 1000))
  }
  async function cleanup(path) {
    await rm(path, { recursive: true, force: true })
    directories.delete(path)
  }
  ctx.effect(() => async () => {
    controller.abort()
    await Promise.allSettled([...tasks])
    await Promise.allSettled([...directories].map(cleanup))
    cooldowns.clear(); client.cache.clear()
  })
  async function send(session, content) { signal.throwIfAborted(); return session.send(content) }
  async function sendAudio(session, part, audio, directory, title) {
    try {
      let path = part.path
      if (session.platform === 'qq' || session.platform === 'ntqq') {
        path = part.path.replace(/\.wav$/, '.silk')
        await ctx.ffmpeg.transcodeAudio(part.path, path, { format: 'silk' })
        signal.throwIfAborted()
      }
      await send(session, h('audio', { src: pathToFileURL(path).href, duration: part.duration }))
      return 'voice'
    } catch { signal.throwIfAborted(); logger.warn('语音条发送失败，改发音频文件') }
    let fallback = join(directory, 'fallback.m4a'), filename = audioFilename(title)
    try { await ctx.ffmpeg.transcodeAudio(audio.fullPath, fallback, { format: 'm4a' }) }
    catch { signal.throwIfAborted(); fallback = audio.fullPath; filename = audioFilename(title, '.wav') }
    signal.throwIfAborted()
    try {
      await send(session, h.text('语音条发送失败，已改为发送音频文件。'))
      await send(session, h('file', { src: pathToFileURL(fallback).href, title: filename }))
      return 'file'
    } catch { signal.throwIfAborted(); return 'failed' }
  }
  async function handle(session, query) {
    let request
    try { request = parseMediaRequest(query) }
    catch (error) { return send(session, h.text(error instanceof UserVisibleError ? error.message : '参数无效。')) }
    let wait = remaining(session)
    if (wait) return send(session, h.text(`操作太频繁，请 ${wait} 秒后再试。`))
    let release, directory, success = false
    try {
      release = await semaphore.acquire(signal)
      wait = remaining(session)
      if (wait) return await send(session, h.text(`操作太频繁，请 ${wait} 秒后再试。`))
      if (config.cooldown_seconds > 0) cooldowns.set(key(session), performance.now() + config.cooldown_seconds * 1000)
      const storage = await ctx.storage.dir()
      signal.throwIfAborted()
      directory = await mkdtemp(join(storage, 'task-'))
      directories.add(directory)
      let meta, sources
      try {
        meta = selectPage(await client.view(request.bvid), request.page)
        if (request.range && meta.duration > 0 && request.range.start >= meta.duration) throw new UserVisibleError(`始时间必须小于音频总时长（${formatDuration(meta.duration)}）。`)
        sources = await client.download(request.bvid, meta.cid, directory)
      } catch (error) { signal.throwIfAborted(); throw userError(error) }
      const audio = await prepareAudio(ctx.ffmpeg, sources, directory, request.range, config, signal)
      for (const path of sources) await rm(path, { force: true })
      if (config.send_progress) await send(session, h.text(progressText(meta, request.range ? { start: audio.start, end: audio.end } : undefined, request.page !== undefined)))
      for (const [index, part] of audio.paths.entries()) {
        const mode = await sendAudio(session, part, audio, directory, meta.title)
        if (mode === 'failed') { await send(session, h.text('语音与音频文件都发送失败，请稍后重试。')); return }
        success = true
        if (mode === 'file') return
        if (index + 1 < audio.paths.length && config.audio_send_interval > 0) await delay(config.audio_send_interval * 1000, undefined, { signal })
      }
      if (audio.truncated) await send(session, h.text(`音频共 ${formatDuration(audio.duration)}，超过单次 ${audio.paths.length} 段限制，仅发送前 ${audio.paths.length} 段（每段 ${config.audio_chunk_seconds} 秒）。`))
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof QueueTimeoutError) await send(session, h.text('当前任务较多，请稍后再试。'))
      else if (error instanceof UserVisibleError) await send(session, h.text(error.message))
      else { logger.warn('B站音频处理失败：%s', error.name); await send(session, h.text('处理失败，请稍后再试。详情已写入日志。')) }
    } finally {
      release?.()
      if (directory) {
        if (success && !signal.aborted) ctx.timeout(() => cleanup(directory).catch(() => {}), 600000)
        else await cleanup(directory)
      }
    }
  }
  ctx.command('提取音频 [query:text]', '提取 B站视频音频，支持 P编号和始末时间', { authority: 'everyone' })
    .action(async ({ session }, query = '') => {
      if (signal.aborted) return
      const task = handle(session, query)
      tasks.add(task)
      try { await task } finally { tasks.delete(task) }
    })
}
