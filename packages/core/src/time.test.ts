import { afterEach, describe, expect, it } from 'vitest'
import { setZh } from './i18n'
import { ago, agoLong, dayOf } from './time'

const at = (secondsAgo: number) => new Date(Date.UTC(2026, 0, 10) - secondsAgo * 1000).toISOString()
const now = Date.UTC(2026, 0, 10)

describe('time', () => {
  afterEach(() => setZh(false))

  it('says how long ago briefly', () => {
    expect(ago(at(5), now)).toBe('now')
    expect(ago(at(5 * 60), now)).toBe('5m')
    expect(ago(at(3 * 3600), now)).toBe('3h')
    expect(ago(at(2 * 86_400), now)).toBe('2d')
    expect(ago('nonsense', now)).toBe('')
  })

  it('says it in words, in both languages', () => {
    expect(agoLong(at(10), now)).toBe('just now')
    expect(agoLong(at(60), now)).toBe('1 minute ago')
    expect(agoLong(at(7200), now)).toBe('2 hours ago')
    setZh(true)
    expect(agoLong(at(10), now)).toBe('刚刚')
    expect(agoLong(at(300), now)).toBe('5 分钟前')
  })

  it('groups timestamps by day', () => {
    const base = new Date(2026, 11, 16, 15, 0)
    expect(dayOf(new Date(2026, 11, 16, 9, 0).getTime(), base)).toBe('Today')
    expect(dayOf(new Date(2026, 11, 15, 23, 0).getTime(), base)).toBe('Yesterday')
    expect(dayOf(new Date(2026, 11, 3, 8, 0).getTime(), base)).toBe('2026-12-03')
  })
})
