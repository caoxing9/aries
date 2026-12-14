import { afterEach, describe, expect, it } from 'vitest'
import { setLang } from '@/i18n'
import { openFolderLabel, revealLabel } from './reveal'

const SYSTEMS = ['darwin', 'win32', 'linux']
const show = () => SYSTEMS.map((p) => revealLabel(p))
const open = () => SYSTEMS.map((p) => openFolderLabel(p))

describe('showing and opening a folder', () => {
  afterEach(() => setLang('en'))

  it("names the system's own file manager, in either language", () => {
    expect(show()).toEqual(['Show in Finder', 'Show in File Explorer', 'Show in file manager'])
    expect(open()).toEqual(['Open in Finder', 'Open in File Explorer', 'Open in file manager'])
    setLang('zh')
    expect(show()).toEqual(['在访达中显示', '在文件资源管理器中显示', '在文件管理器中显示'])
    expect(open()).toEqual(['在访达中打开', '在文件资源管理器中打开', '在文件管理器中打开'])
  })
})
