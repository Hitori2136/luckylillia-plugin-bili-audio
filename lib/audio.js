import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { UserVisibleError, formatDuration } from './request.js'

const sampleRate = 16000
const frameBytes = 2

export function wavHeader(frames) {
  const bytes = frames * frameBytes
  if (!Number.isSafeInteger(frames) || frames <= 0 || bytes > 0xffffffff - 36) throw new UserVisibleError('音频为空或长度超过 WAV 格式上限，无法发送。')
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(bytes + 36, 4); header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * frameBytes, 28)
  header.writeUInt16LE(frameBytes, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(bytes, 40)
  return header
}

async function writeRange(sourcePath, targetPath, startFrame, endFrame, signal) {
  const source = await open(sourcePath, 'r')
  let target
  try {
    target = await open(targetPath, 'w')
    await target.writeFile(wavHeader(endFrame - startFrame))
    const buffer = Buffer.alloc(256 * 1024)
    let position = startFrame * frameBytes, remaining = (endFrame - startFrame) * frameBytes
    while (remaining > 0) {
      signal.throwIfAborted()
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, remaining), position)
      if (!bytesRead) throw new UserVisibleError('音频数据不完整，无法发送。')
      await target.writeFile(buffer.subarray(0, bytesRead))
      position += bytesRead; remaining -= bytesRead
    }
  } finally { await source.close(); await target?.close() }
}

export async function prepareAudio(ffmpeg, sources, directory, range, config, signal) {
  const pcmPath = join(directory, 'audio.pcm')
  const pcmFile = await open(pcmPath, 'w')
  let frames = 0
  try {
    for (const path of sources) {
      signal.throwIfAborted()
      let pcm
      try { pcm = await ffmpeg.decodeAudio(path, { sampleRate, channels: 1 }) }
      catch { signal.throwIfAborted(); throw new UserVisibleError('音频转码失败，请确认 FFmpeg 媒体服务可用。') }
      signal.throwIfAborted()
      if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % frameBytes) throw new UserVisibleError('音频为空或格式异常，无法发送。')
      frames += pcm.length / frameBytes
      if (frames * frameBytes > 0xffffffff - 36) throw new UserVisibleError('音频长度超过 WAV 格式上限，请选择较短的视频。')
      await pcmFile.writeFile(pcm)
    }
  } finally { await pcmFile.close() }
  const duration = frames / sampleRate
  const start = (range?.start || 0) * sampleRate
  const end = range?.end === undefined ? frames : Math.min(frames, range.end * sampleRate)
  if (start >= frames) throw new UserVisibleError(`始时间必须小于音频总时长（${formatDuration(duration)}）。`)
  if (end <= start) throw new UserVisibleError('时间范围无效，始时间须非负，末时间须大于始时间。')
  const fullPath = join(directory, 'audio.wav')
  await writeRange(pcmPath, fullPath, start, end, signal)
  const selectedDuration = (end - start) / sampleRate
  const paths = []
  let totalChunks = 1
  if (config.enable_slicing) {
    const chunkFrames = config.audio_chunk_seconds * sampleRate
    totalChunks = Math.ceil((end - start) / chunkFrames)
    for (let i = 0; i < Math.min(totalChunks, config.max_audio_chunks); i++) {
      const path = join(directory, `part_${String(i + 1).padStart(3, '0')}.wav`)
      const from = start + i * chunkFrames, to = Math.min(end, from + chunkFrames)
      await writeRange(pcmPath, path, from, to, signal)
      paths.push({ path, duration: (to - from) / sampleRate })
    }
  } else paths.push({ path: fullPath, duration: selectedDuration })
  await rm(pcmPath, { force: true })
  return { fullPath, paths, duration: selectedDuration, start: start / sampleRate, end: end / sampleRate, totalChunks, truncated: totalChunks > paths.length }
}
