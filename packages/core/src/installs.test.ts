import { describe, expect, it } from 'vitest'
import { elapsed, installsListed, installTold } from './installs'

describe('installs', () => {
  it('follows an install for every provider of its family, keeping the last line', () => {
    let s = installTold({}, { family: 'dsh', providers: ['dsh', 'dsh-2'], running: true, line: '', elapsedMs: 0 }, 1000)
    expect(s).toEqual({
      dsh: { running: true, line: undefined, startedAt: 1000 },
      'dsh-2': { running: true, line: undefined, startedAt: 1000 },
    })
    s = installTold(s, { providers: ['dsh'], running: true, line: 'added 12 packages', elapsedMs: 4000 }, 5000)
    expect(s.dsh).toEqual({ running: true, line: 'added 12 packages', startedAt: 1000 })
    s = installTold(s, { providers: ['dsh'], running: true, line: '', elapsedMs: 5000 }, 6000)
    expect(s.dsh?.line).toBe('added 12 packages')
  })

  it('ends with nothing when it worked, and with why and the log when it failed', () => {
    const was = { dsh: { running: true, startedAt: 0 }, codex: { running: true, startedAt: 0 } }
    const s = installTold(was, { providers: ['dsh'], running: false }, 10)
    expect(s).toEqual({ codex: was.codex })
    const failed = installTold(
      s,
      { providers: ['codex'], running: false, error: 'no space', log: ['a', 'no space'] },
      10,
    )
    expect(failed.codex).toEqual({ running: false, error: 'no space', log: ['a', 'no space'] })
  })

  it('takes what the service lists as all that runs', () => {
    const was = { dsh: { running: true, startedAt: 0 }, codex: { running: false, error: 'no space' } }
    const s = installsListed(
      was,
      { installs: [{ providers: ['claude'], running: true, line: 'x', elapsedMs: 2000 }] },
      9000,
    )
    expect(s).toEqual({ codex: was.codex, claude: { running: true, line: 'x', startedAt: 7000 } })
  })

  it('says how long', () => {
    expect(elapsed(7_400)).toBe('0:07')
    expect(elapsed(760_000)).toBe('12:40')
  })
})
