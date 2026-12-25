import { describe, expect, it } from 'vitest'
import { APP_ICONS, DEFAULT_APP_ICON } from '@aries/core/appIcons'
import { MARK_LOOKS } from '@aries/core/mark'
import swift from '../../targets/live-activity/AriesLiveActivity.swift?raw'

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
      const light = look.motif === 'jelly' ? MARK_LOOKS.ember.light : look.light
      expect(looks[id].light, id).toEqual([...(light?.lines ?? [])])
    }
  })

  it('falls back to the default icon', () => {
    expect(swift).toContain(`private static let fallback = "${DEFAULT_APP_ICON}"`)
  })
})
