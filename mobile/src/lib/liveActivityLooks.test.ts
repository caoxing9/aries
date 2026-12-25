// The Live Activity draws the icon's mark in Swift (it cannot run the app's
// JavaScript), with the horns' outline and each icon's colours copied from `@aries/core/mark`: they
// stay the same as the app's, and every icon has them.

import { describe, expect, it } from 'vitest'
import { APP_ICONS, DEFAULT_APP_ICON } from '@aries/core/appIcons'
import { HORNS, HORNS_SMALL, MARK_LOOKS } from '@aries/core/mark'
import icon from '../../../assets/app-icon/icon-macos.svg?raw'
import swift from '../../targets/live-activity/AriesLiveActivity.swift?raw'

/** The widget's `looks`: each icon's light and dark lines, as `#rrggbb`. */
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
      // The pet's light lines are its sparks' (it is drawn as jelly in the app); the circle takes the ember's.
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
