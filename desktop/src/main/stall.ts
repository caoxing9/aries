import type { EventEmitter } from 'node:events'

export interface StallableRequest extends EventEmitter {
  abort(): void
}

export function failWhenStalled(request: StallableRequest, fail: (error: Error) => void, timeout: number): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastActivity = Date.now()
  let done = false

  const stop = () => {
    done = true
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  const schedule = (delay: number) => {
    if (done) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (done) return
      const remaining = timeout - (Date.now() - lastActivity)
      if (remaining > 0) {
        schedule(remaining)
        return
      }
      stop()
      request.abort()
      fail(new Error('Request timed out'))
    }, delay)
  }

  const touch = () => {
    lastActivity = Date.now()
  }

  schedule(timeout)
  request.on('response', (response: EventEmitter) => {
    touch()
    response.on('data', touch)
    for (const end of ['end', 'error', 'aborted', 'close']) response.on(end, stop)
  })
  for (const end of ['error', 'abort']) request.on(end, stop)
}
