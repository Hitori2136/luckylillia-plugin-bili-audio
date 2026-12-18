export class QueueTimeoutError extends Error {}

export class Semaphore {
  constructor(limit) { this.limit = limit; this.active = 0; this.queue = [] }
  async acquire(signal, timeout = 15000) {
    signal.throwIfAborted()
    if (this.active < this.limit) { this.active++; return this.releaseOnce() }
    return new Promise((resolve, reject) => {
      const waiter = { resolve: () => { cleanup(); resolve(this.releaseOnce()) } }
      const remove = () => { const index = this.queue.indexOf(waiter); if (index !== -1) this.queue.splice(index, 1) }
      const abort = () => { cleanup(); remove(); reject(signal.reason) }
      const timer = setTimeout(() => { cleanup(); remove(); reject(new QueueTimeoutError()) }, timeout)
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
      signal.addEventListener('abort', abort, { once: true })
      this.queue.push(waiter)
    })
  }
  releaseOnce() {
    let released = false
    return () => {
      if (released) return
      released = true
      const waiter = this.queue.shift()
      if (waiter) waiter.resolve()
      else this.active--
    }
  }
}
