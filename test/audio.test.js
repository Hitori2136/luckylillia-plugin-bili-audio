import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { prepareAudio } from '../lib/audio.js'
import { defaults } from '../lib/config.js'
import { UserVisibleError } from '../lib/request.js'

const bytesPerSecond = 16000 * 2
const signal = () => new AbortController().signal

async function fixture(t) {
  const base = resolve(tmpdir())
  const directory = await mkdtemp(join(base, 'bili-audio-test-'))
  t.after(async () => {
    assert.equal(dirname(directory), base)
    assert(basename(directory).startsWith('bili-audio-test-'))
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

function decoder(buffers) {
  let index = 0
  return { async decodeAudio() { return buffers[index++] } }
}

test('多段源文件按顺序合并成完整的 16 kHz 单声道 WAV', async t => {
  const directory = await fixture(t)
  const first = Buffer.alloc(bytesPerSecond, 1)
  const second = Buffer.alloc(bytesPerSecond, 2)
  const audio = await prepareAudio(decoder([first, second]), ['one', 'two'], directory, undefined, defaults, signal())
  const wav = await readFile(audio.fullPath)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(40), bytesPerSecond * 2)
  assert.deepEqual(wav.subarray(44), Buffer.concat([first, second]))
  assert.equal(audio.duration, 2)
  assert.equal(audio.paths.length, 1)
  await assert.rejects(stat(join(directory, 'audio.pcm')), { code: 'ENOENT' })
})

test('起止时间裁剪到正确的 PCM 数据位置', async t => {
  const directory = await fixture(t)
  const source = Buffer.concat([Buffer.alloc(bytesPerSecond, 1), Buffer.alloc(bytesPerSecond, 2), Buffer.alloc(bytesPerSecond, 3)])
  const audio = await prepareAudio(decoder([source]), ['source'], directory, { start: 1, end: 2 }, defaults, signal())
  assert.deepEqual((await readFile(audio.fullPath)).subarray(44), Buffer.alloc(bytesPerSecond, 2))
  assert.equal(audio.duration, 1)
  assert.equal(audio.start, 1)
  assert.equal(audio.end, 2)
})

test('末时间超过总时长时自动取实际结尾', async t => {
  const directory = await fixture(t)
  const audio = await prepareAudio(decoder([Buffer.alloc(bytesPerSecond * 2)]), ['source'], directory, { start: 1, end: 100 }, defaults, signal())
  assert.equal(audio.start, 1)
  assert.equal(audio.end, 2)
  assert.equal(audio.duration, 1)
})

test('切片达到数量上限时保留完整音频供文件回退使用', async t => {
  const directory = await fixture(t)
  const config = { ...defaults, enable_slicing: true, audio_chunk_seconds: 2, max_audio_chunks: 2 }
  const audio = await prepareAudio(decoder([Buffer.alloc(bytesPerSecond * 5)]), ['source'], directory, undefined, config, signal())
  assert.deepEqual(audio.paths.map(part => part.duration), [2, 2])
  assert.equal(audio.totalChunks, 3)
  assert.equal(audio.truncated, true)
  assert.equal(audio.duration, 5)
  assert.equal((await readFile(audio.fullPath)).length, 44 + bytesPerSecond * 5)
})

test('拒绝超出音频长度的始时间及不完整的 PCM 样本', async t => {
  const directory = await fixture(t)
  await assert.rejects(prepareAudio(decoder([Buffer.alloc(bytesPerSecond)]), ['source'], directory, { start: 1 }, defaults, signal()), UserVisibleError)
  await assert.rejects(prepareAudio(decoder([Buffer.alloc(1)]), ['source'], directory, undefined, defaults, signal()), UserVisibleError)
})

test('取消任务后不继续执行转码', async t => {
  const directory = await fixture(t)
  const controller = new AbortController()
  const reason = new Error('停止插件')
  controller.abort(reason)
  let decoded = false
  const media = { async decodeAudio() { decoded = true; return Buffer.alloc(bytesPerSecond) } }
  await assert.rejects(prepareAudio(media, ['source'], directory, undefined, defaults, controller.signal), error => error === reason)
  assert.equal(decoded, false)
})
