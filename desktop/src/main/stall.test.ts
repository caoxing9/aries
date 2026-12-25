import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { failWhenStalled } from './stall'

class Request extends EventEmitter {
  aborted = false
  abort() {
    this.aborted = true
    this.emit('abort')
  }
}

describe('an update request that stops answering', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fails once no answer has come for its timeout', () => {
    const request = new Request()
    const fail = vi.fn()
    failWhenStalled(request, fail, 60_000)
    vi.advanceTimersByTime(59_999)
    expect(fail).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(request.aborted).toBe(true)
    expect(fail).toHaveBeenCalledWith(new Error('Request timed out'))
  })

  it('still fails once sent: Electron says a request is finished and closed as soon as it is sent', () => {
    const request = new Request()
    const fail = vi.fn()
    failWhenStalled(request, fail, 60_000)
    request.emit('finish')
    request.emit('close')
    vi.advanceTimersByTime(60_000)
    expect(fail).toHaveBeenCalledTimes(1)
  })

  it('goes on while the body keeps coming without churning timers per chunk, and fails once it stops', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const request = new Request()
    const response = new EventEmitter()
    const fail = vi.fn()
    failWhenStalled(request, fail, 60_000)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(50_000)
    request.emit('response', response)
    for (let i = 0; i < 200; i++) {
      vi.advanceTimersByTime(100)
      response.emit('data', Buffer.alloc(1))
    }
    expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(3)
    expect(fail).not.toHaveBeenCalled()
    vi.advanceTimersByTime(59_999)
    expect(fail).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fail).toHaveBeenCalledTimes(1)
    setTimeoutSpy.mockRestore()
  })

  it('stops watching once the request or response is over, however it ended', () => {
    for (const end of [
      (_r: Request, res: EventEmitter) => res.emit('end'),
      (_r: Request, res: EventEmitter) => res.emit('close'),
      (r: Request) => r.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED')),
      (r: Request) => r.abort(),
    ]) {
      const request = new Request()
      const response = new EventEmitter()
      const fail = vi.fn()
      failWhenStalled(request, fail, 60_000)
      request.emit('response', response)
      end(request, response)
      vi.advanceTimersByTime(10 * 60_000)
      expect(fail).not.toHaveBeenCalled()
    }
  })
})
