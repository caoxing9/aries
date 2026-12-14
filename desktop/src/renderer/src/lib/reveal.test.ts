import { afterEach, describe, expect, it } from 'vitest'
import { setLang } from '@/i18n'
import { revealLabel } from './reveal'

const labels = () => ['darwin', 'win32', 'linux'].map((p) => revealLabel(p))

describe('revealLabel', () => {
  afterEach(() => setLang('en'))

  it("names the system's own file manager, in either language", () => {
    expect(labels()).toEqual(['Show in Finder', 'Show in File Explorer', 'Show in file manager'])
    setLang('zh')
    expect(labels()).toEqual(['在访达中显示', '在文件资源管理器中显示', '在文件管理器中显示'])
  })
})
