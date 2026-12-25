import type { EventEmitter } from 'node:events'

export interface StallableRequest extends EventEmitter {
  abort(): void
}

export function failWhenStalled(request: StallableRequest, fail: (error: Error) => void, timeout: number): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => clearTimeout(timer)
  const wait = () => {
    stop()
    timer = setTimeout(() => {
      request.abort()
      fail(new Error('Request timed out'))
    }, timeout)
  }
  wait()
  request.on('response', (response: EventEmitter) => {
    wait()
    response.on('data', wait)
    for (const end of ['end', 'error', 'aborted']) response.on(end, stop)
  })
  for (const end of ['error', 'abort']) request.on(end, stop)
}
