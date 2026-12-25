import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Bridge } from './bridge'
import { activityFrom, eventsFrom, PushRecord, resetPushCache, syncServices, updateRecord, type Wants } from './push'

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
    r.register('new-id', { ...phone(''), token: '' })
    expect(r.devices.map(([id]) => id)).toEqual(['other'])
  })
})

describe('async push sync concurrency and write failures', () => {
  const dirs: string[] = []
  const prevData = process.env.ARIES_DATA_DIR
  const prevService = process.env.ARIES_SERVICE_HOME

  afterEach(() => {
    if (prevData === undefined) delete process.env.ARIES_DATA_DIR
    else process.env.ARIES_DATA_DIR = prevData
    if (prevService === undefined) delete process.env.ARIES_SERVICE_HOME
    else process.env.ARIES_SERVICE_HOME = prevService
    resetPushCache()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  const makeWants = (token: string, pairing: string): Wants => ({
    token,
    env: 'production',
    app: 'dev.aries.app',
    lang: 'en',
    icon: '',
    hide: false,
    pairing,
    space: null,
    events: { finished: true, permission: true, attention: true, usage: true, workers: false },
    activity: { start: '', live: '' },
  })

  it('preserves concurrent registrations when syncServices applies forgotten removals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-push-race-'))
    dirs.push(dir)
    const home = join(dir, 'service')
    mkdirSync(home, { recursive: true })
    process.env.ARIES_DATA_DIR = dir
    process.env.ARIES_SERVICE_HOME = home
    resetPushCache()

    updateRecord((r) => r.register('dev-old', makeWants('tok-old', 'pair-old')))
    writeFileSync(join(home, 'push-forgotten.json'), JSON.stringify([{ device: 'dev-old', pairing: 'pair-old' }]))

    const written = new Set<string>([home])
    const syncing = syncServices(null, ['pair-old', 'pair-new'], null, () => home, written)
    updateRecord((r) => r.register('dev-new', makeWants('tok-new', 'pair-new')))

    const gone = await syncing
    expect(gone).toEqual([['dev-old', 'pair-old']])

    const persisted = PushRecord.load()
    expect(persisted.devices.map(([id]) => id)).toEqual(['dev-new'])

    const servicePush = JSON.parse(readFileSync(join(home, 'push.json'), 'utf8')) as { devices: Wants[] }
    expect(servicePush.devices.map((d) => d.token)).toEqual(['tok-new'])
  })

  it('re-runs Bridge.syncPushes when marked dirty during an in-flight sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-push-dirty-'))
    dirs.push(dir)
    const home = join(dir, 'service')
    mkdirSync(home, { recursive: true })
    process.env.ARIES_DATA_DIR = dir
    process.env.ARIES_SERVICE_HOME = home
    resetPushCache()

    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false, pushEvery: 3_600_000 })
    const info = await bridge.info()
    expect(info).not.toBeNull()
    const token = info!.token

    updateRecord((r) => r.register('phone-1', makeWants('t1', token)))
    const first = bridge.syncPushes()
    updateRecord((r) => r.register('phone-2', makeWants('t2', token)))
    const second = bridge.syncPushes()
    await Promise.all([first, second])

    const servicePush = JSON.parse(readFileSync(join(home, 'push.json'), 'utf8')) as { devices: Wants[] }
    expect(servicePush.devices.map((d) => d.token).sort()).toEqual(['t1', 't2'])
  })

  it('does not cache lastWrittenServiceJson when writePrivateAsync fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-push-fail-'))
    dirs.push(dir)
    const home = join(dir, 'service')
    const blocker = join(home, 'push.json')
    mkdirSync(blocker, { recursive: true })
    process.env.ARIES_DATA_DIR = dir
    process.env.ARIES_SERVICE_HOME = home
    resetPushCache()

    updateRecord((r) => r.register('phone-1', makeWants('t1', 'pair-1')))
    const written = new Set<string>()
    await syncServices(null, ['pair-1'], null, () => home, written)

    rmSync(blocker, { recursive: true, force: true })
    await syncServices(null, ['pair-1'], null, () => home, written)

    const servicePush = JSON.parse(readFileSync(blocker, 'utf8')) as { devices: Wants[] }
    expect(servicePush.devices.map((d) => d.token)).toEqual(['t1'])
  })
})
