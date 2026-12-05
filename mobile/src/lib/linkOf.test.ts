import { describe, expect, it } from 'vitest'
import { latencyTone, linkOf } from './linkOf'

const open = { status: 'open', hostname: 'mac', version: '1', via: 'p2p' } as const

describe('the link as the screen shows it', () => {
  it('colours a connection by its round trip: green under 150 ms, amber to 500, red past it', () => {
    expect([8, 95, 149, 150, 500, 501, 2000].map(latencyTone)).toEqual([
      'success',
      'success',
      'success',
      'warning',
      'warning',
      'destructive',
      'destructive',
    ])
    expect(linkOf(open, true, false, 280)).toMatchObject({ phase: 'open', tone: 'warning', latencyMs: 280 })
    // Not measured yet: green, no number.
    expect(linkOf(open, true, false, null)).toMatchObject({ tone: 'success', breathing: false })
    expect(linkOf(open, true, false, null).latencyMs).toBeUndefined()
  })

  it('breathes while connecting, and is a grey ring when nothing can be reached', () => {
    expect(linkOf({ status: 'connecting', attempt: 2, error: 'x' }, true, true)).toMatchObject({
      phase: 'reconnecting',
      tone: 'warning',
      breathing: true,
    })
    expect(linkOf({ status: 'connecting', attempt: 0 }, false, true)).toMatchObject({ phase: 'offline', tone: 'off' })
    expect(linkOf({ status: 'closed', error: 'no', retryInMs: 0 }, true, true)).toMatchObject({
      phase: 'failed',
      tone: 'off',
      breathing: false,
    })
    // Just lost: still looks connected, not breathing yet.
    expect(linkOf({ status: 'connecting', attempt: 0 }, true, false)).toMatchObject({
      phase: 'settling',
      breathing: false,
    })
  })
})
