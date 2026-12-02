import { describe, expect, it } from 'vitest'
import { digitOf, matches, parseShortcut } from './keys'

const press = (
  code: string,
  key: string,
  mods: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey', boolean>> = {},
) => ({
  code,
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
})

describe('keys', () => {
  it('reads shortcuts as macOS writes them', () => {
    expect(parseShortcut('⇧⌘T')).toEqual({ meta: true, ctrl: false, shift: true, alt: false, key: 't' })
    expect(parseShortcut('⌘,')).toEqual({ meta: true, ctrl: false, shift: false, alt: false, key: ',' })
    expect(parseShortcut('⌃`')).toEqual({ meta: false, ctrl: true, shift: false, alt: false, key: '`' })
    expect(parseShortcut('⌘↵')?.key).toBe('enter')
    expect(parseShortcut('⌘1–9')).toBeNull()
    expect(parseShortcut('')).toBeNull()
  })

  it('matches a press whatever ⇧ made of its key', () => {
    expect(matches(press('KeyT', 'T', { metaKey: true, shiftKey: true }), parseShortcut('⇧⌘T')!)).toBe(true)
    expect(matches(press('KeyT', 't', { metaKey: true }), parseShortcut('⇧⌘T')!)).toBe(false)
    expect(matches(press('Comma', ',', { metaKey: true }), parseShortcut('⌘,')!)).toBe(true)
    expect(matches(press('KeyE', 'e', { metaKey: true }), parseShortcut('⌘E')!)).toBe(true)
  })

  it('reads ⌘1–9', () => {
    expect(digitOf(press('Digit3', '3', { metaKey: true }))).toBe(3)
    expect(digitOf(press('Digit0', '0', { metaKey: true }))).toBeNull()
    expect(digitOf(press('Digit3', '#', { metaKey: true, shiftKey: true }))).toBeNull()
  })
})
