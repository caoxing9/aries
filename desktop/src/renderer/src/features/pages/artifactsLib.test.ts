// The Artifacts page's rules: when a file was made, and what a search finds.
import { beforeEach, describe, expect, it } from 'vitest'
import { setLang } from '@/i18n'
import { inTab, matches, MEDIA, tabShown, whenLabel } from './artifactsLib'

describe('whenLabel', () => {
  beforeEach(() => setLang('en'))
  const now = new Date(2026, 11, 16, 15, 0)

  it('says today and yesterday with the time, else the date', () => {
    expect(whenLabel(new Date(2026, 11, 16, 9, 5).getTime(), now)).toBe('Today 09:05')
    expect(whenLabel(new Date(2026, 11, 15, 23, 59).getTime(), now)).toBe('Yesterday 23:59')
    expect(whenLabel(new Date(2026, 11, 3, 8, 30).getTime(), now)).toBe('12/3 08:30')
    expect(whenLabel(new Date(2025, 10, 30, 8, 30).getTime(), now)).toBe('2025/11/30')
  })

  it('follows the language', () => {
    setLang('zh')
    expect(whenLabel(new Date(2026, 11, 16, 9, 5).getTime(), now)).toBe('今天 09:05')
  })
})

describe('matches', () => {
  const said = ['Report.HTML', 'out', 'Posthog dashboard', 'Claude', 'Aries']

  it('finds a file when every word is somewhere in what is said of it', () => {
    expect(matches('', said)).toBe(true)
    expect(matches('report claude', said)).toBe(true)
    expect(matches('  POSTHOG  ', said)).toBe(true)
    expect(matches('report codex', said)).toBe(false)
  })
})

describe('tabs', () => {
  it('keeps documents out of the first tab', () => {
    expect(['page', 'image', 'video'].every((k) => inTab(MEDIA, k))).toBe(true)
    expect(inTab(MEDIA, 'document')).toBe(false)
    expect(inTab('document', 'document')).toBe(true)
    expect(inTab('image', 'page')).toBe(false)
  })

  it('shows the documents when there is nothing else', () => {
    expect(tabShown(MEDIA, ['document', 'document'])).toBe('document')
    expect(tabShown(MEDIA, ['document', 'image'])).toBe(MEDIA)
    expect(tabShown('video', ['document'])).toBe('video')
    expect(tabShown(MEDIA, [])).toBe('document')
  })
})
