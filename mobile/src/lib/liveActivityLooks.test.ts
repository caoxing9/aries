import { describe, expect, it } from 'vitest'
import { APP_ICONS, DEFAULT_APP_ICON } from '@aries/core/appIcons'
import { HORNS, HORNS_SMALL, MARK_LOOKS } from '@aries/core/mark'
import icon from '../../../assets/app-icon/icon-macos.svg?raw'
import swift from '../../targets/live-activity/AriesLiveActivity.swift?raw'

function widgetLooks(): Record<string, { light: string[]; dark: string[] }> {
  const out: Record<string, { light: string[]; dark: string[] }> = {}
  const entry = /"(\w+)": \(\[([^\]]+)\], \[([^\]]+)\]\)/g
  const hexes = (list: string) => list.split(',').map((h) => `#${h.trim().replace(/^0x/, '')}`)
  for (const [, id, light, dark] of swift.matchAll(entry)) out[id] = { light: hexes(light), dark: hexes(dark) }
  return out
}

describe("the Live Activity's mark", () => {
  const looks = widgetLooks()

  it("has every icon's colours, as the app draws them", () => {
    for (const { id } of APP_ICONS) {
      const look = MARK_LOOKS[id]
      expect(looks[id], id).toBeDefined()
      expect(looks[id].dark, id).toEqual([...look.dark.lines])
      const light = look.motif === 'jelly' ? MARK_LOOKS.ember.light : look.light
      expect(looks[id].light, id).toEqual([...(light?.lines ?? [])])
    }
  })

  it("has the horns' outline", () => {
    const list = /let points: \[CGFloat\] = \[([^\]]+)\]/.exec(swift)?.[1] ?? ''
    expect(list.match(/-?[\d.]+/g)).toEqual(HORNS_SMALL.match(/-?[\d.]+/g))
  })

  it('falls back to the default icon', () => {
    expect(swift).toContain(`static let fallback = "${DEFAULT_APP_ICON}"`)
  })
})

describe('the app icon', () => {
  it('is the horns the apps draw (`gen_icon.py - - horns`)', () => {
    expect(icon).toContain(`d="${HORNS}"`)
  })
})
