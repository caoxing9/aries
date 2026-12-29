import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
let conn: { status: 'connecting' | 'open' | 'closed' } = { status: 'open' }
let remote = false

vi.mock('@/store/app', () => ({
  client: { request },
  notify: vi.fn(),
  useApp: Object.assign((sel: (s: { conn: typeof conn }) => unknown) => sel({ conn }), { getState: () => ({ conn }) }),
}))

vi.mock('./store', () => ({
  onAnotherComputer: () => remote,
  useHosts: Object.assign((sel: (s: { state: null }) => unknown) => sel({ state: null }), {
    getState: () => ({ state: null }),
  }),
}))

const { capWords, parseSpaceLimits, refreshSpaceLimits, useSpaceLimits } = await import('./spaceLimits')

beforeEach(() => {
  request.mockReset()
  conn = { status: 'open' }
  remote = false
  useSpaceLimits.setState({ caps: {}, spends: {} })
})

describe('spaceLimits', () => {
  it('validates caps and spends payloads defensively', () => {
    expect(parseSpaceLimits(null)).toBeNull()
    expect(parseSpaceLimits({ caps: {} })).toBeNull()
    expect(
      parseSpaceLimits({
        caps: { '/a': 50, '/zero': 0, '/neg': -5, '/bad': '10' },
        spends: {
          '/a': { spent: 12.5, cap: 50 },
          '/bad': { spent: 'x', cap: 50 },
        },
      }),
    ).toEqual({
      caps: { '/a': 50 },
      spends: { '/a': { spent: 12.5, cap: 50 } },
    })
  })

  it('skips refresh when disconnected or on another computer and loads via usage.space_limits.request when open', async () => {
    conn = { status: 'connecting' }
    await refreshSpaceLimits()
    expect(request).not.toHaveBeenCalled()

    conn = { status: 'open' }
    request.mockResolvedValue({
      caps: { '/spaces/work': 40 },
      spends: { '/spaces/work': { spent: 42.5, cap: 40 } },
    })
    await refreshSpaceLimits()
    expect(request).toHaveBeenCalledWith('usage.space_limits.request', {}, 60_000)
    expect(useSpaceLimits.getState()).toEqual({
      caps: { '/spaces/work': 40 },
      spends: { '/spaces/work': { spent: 42.5, cap: 40 } },
    })
    expect(capWords(useSpaceLimits.getState(), '/spaces/work')).toEqual(['$42.50 of $40 this month', 'limit reached'])

    request.mockReset()
    remote = true
    await refreshSpaceLimits()
    expect(request).not.toHaveBeenCalled()
    expect(useSpaceLimits.getState()).toEqual({ caps: {}, spends: {} })
  })
})
