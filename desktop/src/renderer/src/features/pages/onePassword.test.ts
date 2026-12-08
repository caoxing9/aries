import { describe, expect, it } from 'vitest'
import {
  accountHint,
  accountLabel,
  asVariable,
  initiallyTicked,
  type OpField,
  opMissing,
  suggestName,
} from './onePassword'

const field = (id: string, label: string, type = 'STRING', section?: string): OpField => ({
  id,
  label,
  type,
  section,
  reference: `op://v/i/${label}`,
})

describe('1Password picker', () => {
  it('names a field as a variable', () => {
    expect(suggestName('Teable Ops', field('a', 'SIGNOZ_API_KEY'))).toBe('SIGNOZ_API_KEY')
    expect(suggestName('SigNoz', field('a', 'credential', 'CONCEALED'))).toBe('SIGNOZ_CREDENTIAL')
    expect(suggestName('PostHog (prod)', field('a', 'api key', 'CONCEALED', 'Personal'))).toBe(
      'POSTHOG_PROD_PERSONAL_API_KEY',
    )
    expect(suggestName('生产库', field('a', 'password'))).toBe('PASSWORD')
    expect(asVariable('1st token')).toBe('_1ST_TOKEN')
    expect(suggestName('', field('a', '密码'))).toBe('SECRET')
  })

  it('ticks the fields named as variables, else the first secret', () => {
    expect(initiallyTicked([field('a', 'notes'), field('b', 'SIGNOZ_API_KEY'), field('c', 'POSTHOG_KEY')])).toEqual(
      new Set(['b', 'c']),
    )
    expect(initiallyTicked([field('a', 'username'), field('b', 'password', 'CONCEALED')])).toEqual(new Set(['b']))
    expect(initiallyTicked([field('a', 'username')])).toEqual(new Set())
  })

  it('tells apart two accounts of one email at one address', () => {
    const family = { id: 'U1', email: 'me@example.com', url: 'my.1password.com', name: 'Our family', type: 'FAMILY' }
    const unnamed = { id: 'U2', email: 'me@example.com', url: 'my.1password.com', short: 'ABC123' }
    expect(accountLabel(family)).toBe('Our family')
    expect(accountHint(family)).toBe('Family · me@example.com · my.1password.com')
    expect(accountLabel(unnamed)).toBe('me@example.com')
    expect(accountHint(unnamed)).toBe('my.1password.com · ID ABC123')
  })

  it('knows op being absent from what the service says (vars.rs OP_MISSING), not other failures', () => {
    expect(opMissing('The 1Password CLI (op) is not installed')).toBe(true)
    expect(opMissing('1Password did not answer in time (was it unlocked?)')).toBe(false)
    expect(opMissing('No accounts configured for use with 1Password CLI.')).toBe(false)
  })
})
