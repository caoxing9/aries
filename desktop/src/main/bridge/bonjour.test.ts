import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeBrowser extends EventEmitter {
  expire = vi.fn()
  update = vi.fn()
  stop = vi.fn()
}

const browsers: FakeBrowser[] = []
const destroyed: number[] = []

vi.mock('bonjour-service', () => ({
  Bonjour: class {
    readonly id = browsers.length
    find(): FakeBrowser {
      const b = new FakeBrowser()
      browsers.push(b)
      return b
    }
    destroy(): void {
      destroyed.push(this.id)
    }
  },
}))

import { browse, ENTRY_TTL_MS, find, resetBrowsing, stopBrowsing } from './bonjour'

const service = (name: string, key: string, ip: string, port = 6100) => ({
  name,
  port,
  txt: { pk: key },
  addresses: [ip],
})

describe('bonjour discovery cache freshness', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    browsers.length = 0
    destroyed.length = 0
    stopBrowsing()
  })

  afterEach(() => {
    stopBrowsing()
    vi.useRealTimers()
  })

  it('returns cached fresh hits within TTL, then expires and discovers changed IPs after TTL', async () => {
    const firstBrowse = find('key-a', 500)
    expect(browsers).toHaveLength(1)
    browsers[0].emit('up', service('Studio', 'key-a', '10.0.0.10'))
    await expect(firstBrowse).resolves.toBe('10.0.0.10:6100')

    vi.advanceTimersByTime(10_000)
    await expect(find('key-a', 500)).resolves.toBe('10.0.0.10:6100')
    expect(browsers).toHaveLength(1)
    expect(browsers[0].expire).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(ENTRY_TTL_MS)
    const refreshed = find('key-a', 500)
    expect(browsers[0].expire).toHaveBeenCalledTimes(2)
    expect(browsers[0].stop).toHaveBeenCalledTimes(1)
    expect(browsers).toHaveLength(2)

    browsers[1].emit('up', service('Studio', 'key-a', '10.0.0.20'))
    await expect(refreshed).resolves.toBe('10.0.0.20:6100')
  })

  it('drops dead entries after TTL instead of serving stale IPs forever', async () => {
    const first = browse(200)
    browsers[0].emit('up', service('Gone', 'key-dead', '10.0.0.99'))
    vi.advanceTimersByTime(200)
    await expect(first).resolves.toEqual([{ name: 'Gone', key: 'key-dead', addr: '10.0.0.99:6100' }])

    vi.advanceTimersByTime(ENTRY_TTL_MS + 1000)
    const second = find('key-dead', 300)
    expect(browsers).toHaveLength(2)
    vi.advanceTimersByTime(300)
    await expect(second).resolves.toBeNull()
  })

  it('resets the shared browser and resumes active waiters on resetBrowsing()', async () => {
    const pending = find('key-b', 1000)
    expect(browsers).toHaveLength(1)

    resetBrowsing()
    expect(browsers[0].stop).toHaveBeenCalledTimes(1)
    expect(browsers).toHaveLength(2)

    browsers[1].emit('up', service('Mini', 'key-b', '10.0.0.55'))
    await expect(pending).resolves.toBe('10.0.0.55:6100')
  })
})
