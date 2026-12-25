import { describe, expect, it } from 'vitest'
import { APP_ICONS, appIconOfNative, nativeIconName } from './appIcons'

describe('app icons', () => {
  it('names the phone’s alternates as the config plugin does, and back', () => {
    expect(nativeIconName('horns')).toBeNull()
    expect(nativeIconName('synthwave')).toBe('Synthwave')
    expect(nativeIconName('ember')).toBe('Ember')
    for (const { id } of APP_ICONS) expect(appIconOfNative(nativeIconName(id))).toBe(id)
    expect(appIconOfNative('Nope')).toBe('horns')
  })
})
