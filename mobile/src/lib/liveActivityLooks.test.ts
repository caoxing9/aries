// The Live Activity draws the magic circle in Swift (it cannot run the app's
// JavaScript), with each icon's colours copied from `@aries/core/mark`: they
// stay the same as the app's, and every icon has them.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_ICONS, DEFAULT_APP_ICON } from '@aries/core/appIcons'
import { MARK_LOOKS } from '@aries/core/mark'

const swift = readFileSync(join(__dirname, '../../targets/live-activity/AriesLiveActivity.swift'), 'utf8')

/** The widget's `looks`: each icon's light and dark lines, as `#rrggbb`. */
function widgetLooks(): Record<string, { light: string[]; dark: string[] }> {
  const out: Record<string, { light: string[]; dark: string[] }> = {}
  const entry = /"(\w+)": \(\[([^\]]+)\], \[([^\]]+)\]\)/g
  const hexes = (list: string) => list.split(',').map((h) => `#${h.trim().replace(/^0x/, '')}`)
  for (const [, id, light, dark] of swift.matchAll(entry)) out[id] = { light: hexes(light), dark: hexes(dark) }
  return out
}

describe("the Live Activity's magic circle", () => {
  const looks = widgetLooks()

  it("has every icon's colours, as the app draws its circle", () => {
    for (const { id } of APP_ICONS) {
      const look = MARK_LOOKS[id]
      expect(looks[id], id).toBeDefined()
      expect(looks[id].dark, id).toEqual([...look.dark.lines])
      // The pet's light lines are its sparks' (it is drawn as jelly in the app); the circle takes the ember's.
      const light = look.motif === 'jelly' ? MARK_LOOKS.ember.light : look.light
      expect(looks[id].light, id).toEqual([...(light?.lines ?? [])])
    }
  })

  it('falls back to the default icon', () => {
    expect(swift).toContain(`private static let fallback = "${DEFAULT_APP_ICON}"`)
  })
})
