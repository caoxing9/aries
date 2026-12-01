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

describe('notices', () => {
  it('are translated by their own entry, else the template they fill, as the NSH app does', async () => {
    const { setLang, tn } = await import('./index')
    setLang('zh')
    expect(tn('Archived')).toBe('已归档')
    expect(tn('Could not recover: no folder')).toBe('无法恢复：no folder')
    expect(tn('Something no table has')).toBe('Something no table has')
    setLang('en')
    expect(tn('Archived')).toBe('Archived')
  })
})
