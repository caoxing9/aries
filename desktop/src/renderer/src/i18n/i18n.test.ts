import { beforeEach, describe, expect, it } from 'vitest'
import { setLang, t, tf } from './index'

describe('i18n', () => {
  beforeEach(() => setLang('en'))

  it('is English by default and Chinese when chosen, from the NSH app table', () => {
    expect(t('Settings')).toBe('Settings')
    setLang('zh')
    expect(t('Settings')).toBe('设置')
    expect(t('New workspace')).toBe('新对话')
  })

  it('leaves a string with no Chinese in English', () => {
    setLang('zh')
    expect(t('Something nobody wrote down')).toBe('Something nobody wrote down')
  })

  it('fills placeholders in order', () => {
    expect(tf('{} of {}', 2, 5)).toBe('2 of 5')
  })
})
