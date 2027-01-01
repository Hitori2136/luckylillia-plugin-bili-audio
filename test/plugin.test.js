import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service } from '@luckylillia-dev/plugin-sdk'
import { createTestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../lib/index.js'
import { BiliClient } from '../lib/bili-api.js'
import { usage } from '../lib/request.js'

const bvid = 'BV1ikYa6zEkp'

async function host(t, config = {}, { failM4a = false } = {}) {
  const app = await createTestApp()
  let mediaFork, pluginFork
  t.after(async () => {
    await pluginFork?.dispose()
    await mediaFork?.dispose()
    await app.dispose()
  })
  // SDK 1.3 将服务改名为 std:*；真实宿主保留旧名，离线环境补齐同样的映射。
  for (const [legacy, current] of [['http', 'std:http'], ['timer', 'std:timer']]) {
    if (!app.ctx.get(legacy) && app.ctx.get(current)) app.ctx.provide(legacy, app.ctx.get(current))
  }
  const calls = { views: 0, downloads: 0, formats: [] }
  class OfflineMedia extends Service {
    constructor(ctx) { super(ctx, 'ffmpeg') }
    async decodeAudio() { return Buffer.alloc(16000 * 2 * 3) }
    async transcodeAudio(source, target, { format }) {
      calls.formats.push(format)
      if (failM4a && format === 'm4a') throw new Error('模拟 M4A 转码失败')
      await copyFile(source, target)
    }
  }
  app.ctx.on('http/fetch', () => { throw new Error('离线测试禁止联网') })
  t.mock.method(BiliClient.prototype, 'view', async () => {
    calls.views++
    return { cid: 123, title: '离线测试', duration: 3 }
  })
  t.mock.method(BiliClient.prototype, 'download', async (_bvid, _cid, directory) => {
    calls.downloads++
    const source = join(directory, 'source.mp4')
    await writeFile(source, Buffer.from('mock media source'))
    return [source]
  })
  mediaFork = app.ctx.plugin(OfflineMedia)
  await mediaFork
  pluginFork = app.ctx.plugin(plugin, { send_progress: false, ...config })
  await pluginFork
  assert.equal(app.ctx.commands.list().filter(command => command.name === '提取音频').length, 1)
  return { app, calls, disposePlugin: () => pluginFork.dispose() }
}

test('NTQQ 缺参和 QQ 官方机器人群聊 @ 指令均返回用法且不下载', async t => {
  const { app, calls } = await host(t)
  const ntqq = app.bot({ platform: 'ntqq', selfId: '100001' })
  const qq = app.bot({ platform: 'qq', selfId: '100002' })
  assert.deepEqual(await ntqq.receive('/提取音频'), [usage])
  assert.deepEqual(await qq.receive('<at id="100002"/> /提取音频 https://example.com/', { guildId: 'group' }), [usage])
  assert.equal(calls.views, 0)
  assert.equal(calls.downloads, 0)
})

test('冷却按用户和机器人账号隔离，冷却内不会重复下载', async t => {
  const { app, calls } = await host(t, { cooldown_seconds: 600 })
  const first = app.bot({ platform: 'ntqq', selfId: '100001' })
  const second = app.bot({ platform: 'ntqq', selfId: '100002' })
  const command = '/提取音频 ' + bvid
  assert((await first.receive(command, { userId: 'alice' })).some(text => text.includes('<audio')))
  assert((await first.receive(command, { userId: 'alice' })).some(text => text.includes('操作太频繁')))
  assert.equal(calls.downloads, 1)
  assert((await second.receive(command, { userId: 'alice' })).some(text => text.includes('<audio')))
  assert((await first.receive(command, { userId: 'bob' })).some(text => text.includes('<audio')))
  assert.equal(calls.downloads, 3)
})

test('语音发送失败时回退为完整选区的 M4A 文件', async t => {
  const { app, calls } = await host(t)
  const bot = app.bot({ platform: 'ntqq', selfId: '100001' })
  const send = bot.sendMessage.bind(bot)
  t.mock.method(bot, 'sendMessage', async (channel, content, options) => {
    if (String(content).includes('<audio')) throw new Error('模拟语音发送失败')
    return send(channel, content, options)
  })
  const output = await bot.receive('/提取音频 ' + bvid + ' 始1 末2')
  assert(output.some(text => text.includes('已改为发送音频文件')))
  assert(output.some(text => text.includes('<file') && text.includes('.m4a')))
  assert.deepEqual(calls.formats, ['silk', 'm4a'])
})

test('M4A 转码也失败时回退为 WAV 文件', async t => {
  const { app, calls } = await host(t, {}, { failM4a: true })
  const bot = app.bot({ platform: 'qq', selfId: '100002' })
  const send = bot.sendMessage.bind(bot)
  t.mock.method(bot, 'sendMessage', async (channel, content, options) => {
    if (String(content).includes('<audio')) throw new Error('模拟语音发送失败')
    return send(channel, content, options)
  })
  const output = await bot.receive('/提取音频 ' + bvid)
  assert(output.some(text => text.includes('<file') && text.includes('.wav')))
  assert.deepEqual(calls.formats, ['silk', 'm4a'])
})

test('停用插件后清理暂留的媒体目录并卸载指令', async t => {
  const { app, disposePlugin } = await host(t)
  const bot = app.bot({ platform: 'ntqq', selfId: '100001' })
  await bot.receive('/提取音频 ' + bvid)
  const storage = await app.ctx.storage.dir()
  assert((await readdir(storage)).some(name => name.startsWith('task-')))
  await disposePlugin()
  assert.deepEqual(await readdir(storage), [])
  assert.deepEqual(await bot.receive('/提取音频'), [])
})
