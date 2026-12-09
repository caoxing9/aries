import { describe, expect, it } from 'vitest'
import { activityFrom, eventsFrom, PushRecord } from './push'

describe('what a device wants to hear of', () => {
  it("is all for an older app, but a subtask's finished turn", () => {
    expect(eventsFrom(undefined)).toEqual({
      finished: true,
      permission: true,
      attention: true,
      usage: true,
      workers: false,
    })
    expect(eventsFrom({ finished: false, workers: true })).toMatchObject({ finished: false, workers: true })
  })
})

describe("a device's Live Activity tokens", () => {
  it('keeps only hex tokens, and none for an older app', () => {
    expect(activityFrom({ start: 'ab12', live: 'CD34' })).toEqual({ start: 'ab12', live: 'CD34' })
    expect(activityFrom({ start: '../x', live: 7 })).toEqual({ start: '', live: '' })
    expect(activityFrom(undefined)).toEqual({ start: '', live: '' })
  })

  it('are kept with its registration, as the service reads them', () => {
    const r = new PushRecord()
    r.id = 'mac1'
    const events = { finished: true, permission: true, attention: true, usage: true, workers: false }
    const activity = { start: 'aa11', live: 'bb22' }
    r.register('phone', {
      token: 'ff',
      env: 'production',
      app: 'dev.aries.app',
      lang: 'zh',
      icon: 'slime',
      hide: false,
      pairing: 'tok',
      space: null,
      events,
      activity,
    })
    const again = PushRecord.fromJson(r.toJson())
    expect(again.wanting(null)[0]?.activity).toEqual(activity)
    expect(again.wanting(null)[0]?.icon).toBe('slime')
    expect(again.wanting(null)[0]?.app).toBe('dev.aries.app')
    expect(JSON.stringify(r.toJson())).toContain('"activity":{"start":"aa11","live":"bb22"}')
  })
})

describe('one phone', () => {
  const phone = (live: string) => ({
    token: 'ff',
    env: 'production',
    app: 'dev.aries.app',
    lang: 'zh',
    icon: '',
    hide: false,
    pairing: 'tok',
    space: null,
    events: { finished: true, permission: true, attention: true, usage: true, workers: false },
    activity: { start: 'aa', live },
  })

  it('is one device though it made its id again', () => {
    const r = new PushRecord()
    r.register('old-id', phone(''))
    r.register('other', { ...phone(''), token: 'ee' })
    expect(r.register('new-id', phone('bb'))).toBe(true)
    expect(r.devices.map(([id]) => id)).toEqual(['other', 'new-id'])
    // Turned off under the new id: the others stay.
    r.register('new-id', { ...phone(''), token: '' })
    expect(r.devices.map(([id]) => id)).toEqual(['other'])
  })
})
