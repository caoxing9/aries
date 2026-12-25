import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (arg: unknown) => void

const scanSpy = vi.fn()
const stopSpy = vi.fn()
const listeners = new Map<string, Set<Handler>>()

class FakeZeroconf {
  on(event: string, fn: Handler) {
    const set = listeners.get(event) ?? new Set()
    set.add(fn)
    listeners.set(event, set)
  }
  subscribe(event: string, fn: Handler) {
    this.on(event, fn)
    return () => {
      listeners.get(event)?.delete(fn)
    }
  }
  scan(opts: unknown) {
    scanSpy(opts)
  }
  stop() {
    stopSpy()
    for (const fn of listeners.get('stop') ?? []) fn(undefined)
  }
}

function emit(event: string, payload: unknown) {
  for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
}

vi.mock('react-native-zeroconf', () => ({ default: FakeZeroconf }))

const { SCAN_TIMEOUT_MS, find, startScan, useNearby } = await import('./nearby')

beforeEach(() => {
  scanSpy.mockClear()
  stopSpy.mockClear()
  useNearby.setState({ found: {}, scanning: false })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('nearby Bonjour find lifecycle', () => {
  it('stops the mDNS scan immediately when the matching device resolves', async () => {
    const promise = find('key-A', 5000)
    expect(scanSpy).toHaveBeenCalledTimes(1)

    emit('resolved', { name: 'Mac', txt: { pk: 'key-A' }, ipv4: ['192.168.1.5'], port: 9000 })
    await expect(promise).resolves.toBe('192.168.1.5:9000')
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('does not stop an active foreground startScan() when find() resolves', async () => {
    const stopUiScan = startScan()
    expect(useNearby.getState().scanning).toBe(true)

    const promise = find('key-B', 5000)
    emit('resolved', { name: 'MacB', txt: { pk: 'key-B' }, ipv4: ['192.168.1.6'], port: 9001 })
    await expect(promise).resolves.toBe('192.168.1.6:9001')
    expect(stopSpy).not.toHaveBeenCalled()

    stopUiScan()
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps scanning for a concurrent second find() until both finish', async () => {
    vi.useFakeTimers()
    const p1 = find('key-1', 5000)
    const p2 = find('key-2', 5000)
    expect(scanSpy).toHaveBeenCalledTimes(1)

    emit('resolved', { name: 'Mac1', txt: { pk: 'key-1' }, ipv4: ['10.0.0.1'], port: 8001 })
    await expect(p1).resolves.toBe('10.0.0.1:8001')
    expect(stopSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(5000)
    await expect(p2).resolves.toBeNull()
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('stops UI startScan automatically after SCAN_TIMEOUT_MS', () => {
    vi.useFakeTimers()
    const cleanup = startScan()
    expect(useNearby.getState().scanning).toBe(true)
    expect(stopSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(SCAN_TIMEOUT_MS)
    expect(useNearby.getState().scanning).toBe(false)
    expect(stopSpy).toHaveBeenCalledTimes(1)

    cleanup()
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('does not call z.stop() in startScan cleanup while find() is active', async () => {
    vi.useFakeTimers()
    const stopUiScan = startScan()
    const pendingFind = find('key-in-flight', 5000)

    stopUiScan()
    expect(useNearby.getState().scanning).toBe(false)
    expect(stopSpy).not.toHaveBeenCalled()

    emit('resolved', { name: 'MacC', txt: { pk: 'key-in-flight' }, ipv4: ['10.0.0.9'], port: 9999 })
    await expect(pendingFind).resolves.toBe('10.0.0.9:9999')
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })
})
