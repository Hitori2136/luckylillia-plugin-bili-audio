import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMediaRequest, parseTimestamp, selectPage, audioFilename, formatDuration, progressText, UserVisibleError } from '../lib/request.js'

const bvid = 'BV1ikYa6zEkp'

test('接受 BV 号及可选指令前缀，未指定选集时交由默认 P1 处理', () => {
  for (const input of [bvid, '/提取音频 ' + bvid, '！提取音频 ' + bvid]) {
    assert.deepEqual(parseMediaRequest(input), { bvid, page: undefined, range: undefined })
  }
})

test('解析指定分 P、全角冒号及起止时间', () => {
  assert.deepEqual(parseMediaRequest(bvid + ' P17 始02：00 末02:45'), {
    bvid, page: 17, range: { start: 120, end: 165 },
  })
})

test('单独指定始或末时保留正确的开放区间', () => {
  assert.deepEqual(parseMediaRequest(bvid + ' 始17').range, { start: 17, end: undefined })
  assert.deepEqual(parseMediaRequest(bvid + ' 末01:40').range, { start: 0, end: 100 })
})

test('拒绝链接、多个 BV 号、无效分 P 和多余参数', () => {
  for (const input of ['', 'https://www.bilibili.com/video/' + bvid, bvid + ' ' + bvid, bvid + ' P0', bvid + ' P1 P2', bvid + ' 多余参数']) {
    assert.throws(() => parseMediaRequest(input), UserVisibleError, input)
  }
})

test('拒绝重复时间、倒置范围及不合法的秒位', () => {
  for (const suffix of ['始10 始20', '末10 末20', '始20 末10', '始10 末10', '始01:60', '末0']) {
    assert.throws(() => parseMediaRequest(bvid + ' ' + suffix), UserVisibleError, suffix)
  }
})

test('时间支持整数秒、分秒和时分秒，并拒绝负数与小数', () => {
  for (const [value, expected] of [['17', 17], ['02:30', 150], ['1：02：03', 3723]]) {
    assert.equal(parseTimestamp(value, '始'), expected)
  }
  for (const value of ['-1', '1.5', '1:60', '1:60:00', 'abc']) {
    assert.throws(() => parseTimestamp(value, '始'), UserVisibleError)
  }
})

test('默认选中 P1，也可按分 P 使用独立 cid 和时长', () => {
  const data = { title: '视频标题', duration: 300, pages: [
    { page: 1, cid: 11, part: '第一集', duration: 100 },
    { page: 2, cid: 22, part: '第二集', duration: 200 },
  ] }
  assert.equal(selectPage(data).cid, 11)
  assert.deepEqual(selectPage(data, 2), {
    cid: 22, title: '视频标题', pageTitle: '第二集', pageNumber: 2, duration: 200,
  })
  assert.throws(() => selectPage(data, 3), UserVisibleError)
})

test('缺少选集信息时仅允许有效的主 cid 作为 P1', () => {
  assert.equal(selectPage({ cid: 123, title: '单集', duration: 60 }).cid, 123)
  assert.throws(() => selectPage({ cid: 123 }, 2), UserVisibleError)
  assert.throws(() => selectPage({ cid: 0 }), UserVisibleError)
})

test('音频文件名适用于 Windows，并保留指定扩展名', () => {
  assert.equal(audioFilename('CON'), '_CON.m4a')
  assert.equal(audioFilename('a/b:c', '.wav'), 'a b c.wav')
  assert.equal(audioFilename('   '), 'B站视频.m4a')
})

test('进度包含选集与实际裁剪范围', () => {
  assert.equal(formatDuration(3723), '1:02:03')
  assert.equal(progressText({ title: '标题', pageTitle: '第二集', duration: 200 }, { start: 17, end: 100 }, true),
    ['标题：标题', '选集：第二集', '时长：03:20', '已选取：00:17 至 01:40'].join(String.fromCharCode(10)))
})
