import { describe, expect, it } from 'vitest'
import { diskUsage } from './disk'

describe('diskUsage', () => {
  it('measures used space against user-available bytes', () => {
    expect(diskUsage({ totalBytes: 1024 ** 4, availableBytes: 255.5 * 1024 ** 3 })).toEqual({
      percent: 75,
      used: '768.5 GB',
      total: '1 TB',
      free: '255.5 GB',
    })
  })

  it('shows a full disk and preserves small remaining amounts', () => {
    expect(diskUsage({ totalBytes: 1024, availableBytes: 0 })).toMatchObject({ percent: 100, free: '0 B' })
    expect(diskUsage({ totalBytes: 1024 ** 3, availableBytes: 1024 ** 2 })?.free).toBe('1 MB')
  })

  it('omits unavailable or inconsistent readings', () => {
    for (const availableBytes of [undefined, -1, 101, NaN, '12']) {
      expect(diskUsage({ totalBytes: 100, availableBytes })).toBeNull()
    }
    for (const totalBytes of [undefined, 0, Infinity, NaN]) {
      expect(diskUsage({ totalBytes, availableBytes: 0 })).toBeNull()
    }
  })
})
