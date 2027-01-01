import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { BiliClient, BiliError, DownloadError, isMediaURL, isPublicIP, parsePlayInfo } from '../lib/bili-api.js'
import { defaults } from '../lib/config.js'

function client() {
  const ctx = {
    logger: () => ({ debug() {} }),
    http: { extend: () => ({ fetch() { throw new Error('测试禁止联网') } }), proxy: () => false },
  }
  return new BiliClient(ctx, defaults, new AbortController().signal)
}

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

test('播放地址按分段顺序排列并去重备用地址', () => {
  const segments = parsePlayInfo({ durl: [
    { order: 2, url: 'https://cdn.example.test/two', size: 2 },
    { order: 1, url: 'http://cdn.example.test/one', backup_url: ['https://cdn.example.test/one', '//backup.example.test/one'], size: 3 },
  ] })
  assert.deepEqual(segments, [
    { urls: ['https://cdn.example.test/one', 'https://backup.example.test/one'], size: 3 },
    { urls: ['https://cdn.example.test/two'], size: 2 },
  ])
  assert.throws(() => parsePlayInfo({ durl: [{ order: 1, url: 'file:///local' }] }), BiliError)
  assert.throws(() => parsePlayInfo({ durl: [{ order: 1 }, { order: 1 }] }), BiliError)
})

test('拒绝私有 IP、凭据、非 HTTPS 和非标准端口的媒体地址', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.1.1', '::1', '2001:db8::1']) assert.equal(isPublicIP(address), false)
  assert.equal(isPublicIP('8.8.8.8'), true)
  assert.equal(isPublicIP('2606:4700:4700::1111'), true)
  for (const url of ['http://cdn.example.test/a', 'https://user:pass@cdn.example.test/a', 'https://cdn.example.test:8080/a', 'https://127.0.0.1/a', 'https://host.local/a']) {
    assert.equal(isMediaURL(url), false, url)
  }
  assert.equal(isMediaURL('https://cdn.example.test/a'), true)
})

test('完整下载后发布目标文件并清理临时分片', async t => {
  const directory = await fixture(t)
  const instance = client()
  const data = Buffer.from([1, 2, 3, 4])
  instance.fetch = async () => new Response(data, { headers: { 'content-type': 'application/octet-stream', 'content-length': '4' } })
  const target = join(directory, 'source.mp4')
  assert.equal(await instance.downloadOne('https://cdn.example.test/a', target, 4, 4, performance.now() + 10000), 4)
  assert.deepEqual(await readFile(target), data)
  assert.deepEqual(await readdir(directory), ['source.mp4'])
})

test('没有 Content-Length 时也会按实际下载字节停止超限文件', async t => {
  const directory = await fixture(t)
  const instance = client()
  instance.fetch = async () => new Response(Buffer.from([1, 2, 3]))
  await assert.rejects(instance.downloadOne('https://cdn.example.test/a', join(directory, 'source.mp4'), 2, undefined, performance.now() + 10000),
    error => error instanceof DownloadError && error.tooLarge)
  assert.deepEqual(await readdir(directory), [])
})

test('分段大小不匹配时不会留下可发送的半成品', async t => {
  const directory = await fixture(t)
  const instance = client()
  instance.fetch = async () => new Response(Buffer.from([1, 2, 3]))
  await assert.rejects(instance.downloadOne('https://cdn.example.test/a', join(directory, 'source.mp4'), 10, 4, performance.now() + 10000), DownloadError)
  assert.deepEqual(await readdir(directory), [])
})

test('主 CDN 失败后使用备用地址继续下载', async t => {
  const directory = await fixture(t)
  const instance = client()
  const requested = []
  instance.fetch = async url => {
    requested.push(url)
    return url.endsWith('/fail') ? new Response('unavailable', { status: 503 }) : new Response(Buffer.from([1, 2, 3]))
  }
  const paths = await instance.downloadSegments([{ urls: ['https://cdn.example.test/fail', 'https://cdn.example.test/backup'], size: 3 }], directory, performance.now() + 10000)
  assert.equal(requested.length, 2)
  assert.deepEqual(await readFile(paths[0]), Buffer.from([1, 2, 3]))
})

test('已知分段总量超限时不发起下载', async t => {
  const directory = await fixture(t)
  const instance = client()
  instance.fetch = async () => assert.fail('超限源文件不应发起下载')
  await assert.rejects(instance.downloadSegments([{ urls: ['https://cdn.example.test/a'], size: 101 * 1024 * 1024 }], directory, performance.now() + 10000),
    error => error instanceof DownloadError && error.tooLarge)
  assert.deepEqual(await readdir(directory), [])
})
