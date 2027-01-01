import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Semaphore, QueueTimeoutError } from '../lib/semaphore.js'

test('达到并发上限后按先后顺序放行任务', async () => {
  const semaphore = new Semaphore(1)
  const signal = new AbortController().signal
  const first = await semaphore.acquire(signal)
  const admitted = []
  const second = semaphore.acquire(signal).then(release => { admitted.push(2); return release })
  const third = semaphore.acquire(signal).then(release => { admitted.push(3); return release })
  await setImmediate()
  assert.deepEqual(admitted, [])
  first()
  const releaseSecond = await second
  assert.deepEqual(admitted, [2])
  releaseSecond()
  const releaseThird = await third
  assert.deepEqual(admitted, [2, 3])
  releaseThird()
})

test('取消排队任务后不会占用后续任务的名额', async () => {
  const semaphore = new Semaphore(1)
  const signal = new AbortController().signal
  const release = await semaphore.acquire(signal)
  const controller = new AbortController()
  const waiting = semaphore.acquire(controller.signal)
  const reason = new Error('任务取消')
  controller.abort(reason)
  await assert.rejects(waiting, error => error === reason)
  release()
  const next = await semaphore.acquire(signal, 100)
  next()
})

test('排队超时后可正常处理新任务', async () => {
  const semaphore = new Semaphore(1)
  const signal = new AbortController().signal
  const release = await semaphore.acquire(signal)
  await assert.rejects(semaphore.acquire(signal, 10), QueueTimeoutError)
  release()
  const next = await semaphore.acquire(signal, 100)
  next()
})

test('重复释放同一名额不会突破并发限制', async () => {
  const semaphore = new Semaphore(1)
  const signal = new AbortController().signal
  const first = await semaphore.acquire(signal)
  first(); first()
  const second = await semaphore.acquire(signal)
  let admitted = false
  const third = semaphore.acquire(signal).then(release => { admitted = true; return release })
  await setImmediate()
  assert.equal(admitted, false)
  second()
  const releaseThird = await third
  assert.equal(admitted, true)
  releaseThird()
})
