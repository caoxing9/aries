import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
const connected = new Set<() => void>()
let current: string | null = null
const kept = new Map<string, string>()

vi.stubGlobal('localStorage', {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
})
vi.mock('@/store/app', () => ({
  client: { request },
  onConnected: (handler: () => void) => connected.add(handler),
  useApp: { getState: () => ({ conn: { status: 'open' } }) },
}))
vi.mock('./hosts/store', () => ({ useHosts: { getState: () => ({ state: { current } }) } }))

const { updateSettings } = await import('@/store/settings')
const { followPlanLimits, planLimitsRead, readPlanLimits, usePlanLimits } = await import('./planLimits')

const answer = (used: number) => ({
  providers: [{ providerId: 'codex', displayName: 'Codex', windows: [{ id: '5h', label: 'Session', usedPct: used }] }],
})
const MINUTE = 60_000

vi.useFakeTimers()
followPlanLimits()

beforeEach(() => {
  request.mockReset()
  request.mockResolvedValue(answer(20))
  current = null
  updateSettings({ usageRefreshEvery: 'manual' })
  usePlanLimits.setState({ readings: {}, error: undefined, loading: false })
})

describe('planLimits', () => {
  it('asks for nothing on connecting or over time while refreshed by hand', async () => {
    connected.forEach((handler) => handler())
    await vi.advanceTimersByTimeAsync(120 * MINUTE)
    expect(request).not.toHaveBeenCalled()
    await readPlanLimits()
    expect(request).toHaveBeenCalledTimes(1)
    expect(planLimitsRead().map((p) => p.id)).toEqual(['codex'])
  })

  it('asks at once when an interval is chosen, then at that interval, until it is by hand again', async () => {
    await vi.advanceTimersByTimeAsync(120 * MINUTE)
    updateSettings({ usageRefreshEvery: '10m' })
    await vi.advanceTimersByTimeAsync(0)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(9 * MINUTE)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(request).toHaveBeenCalledTimes(2)
    updateSettings({ usageRefreshEvery: 'manual' })
    await vi.advanceTimersByTimeAsync(120 * MINUTE)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('keeps the last reading of each computer apart, and across a restart', async () => {
    await readPlanLimits()
    current = 'other'
    expect(planLimitsRead()).toEqual([])
    current = null
    expect(planLimitsRead()).toHaveLength(1)
    expect(Object.keys(JSON.parse(kept.get('aries.planLimits') ?? '{}'))).toEqual([''])
  })

  it('drops an answer that arrives after switching computers, and keeps the last reading on a failure', async () => {
    let reply: (answered: unknown) => void = () => {}
    request.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)))
    const late = readPlanLimits()
    current = 'other'
    reply(answer(90))
    expect(await late).toBeNull()
    expect(planLimitsRead()).toEqual([])
    await readPlanLimits()
    request.mockRejectedValueOnce(new Error('offline'))
    expect(await readPlanLimits()).toBeNull()
    expect(usePlanLimits.getState()).toMatchObject({ error: 'offline', loading: false })
    expect(planLimitsRead()).toHaveLength(1)
  })
})
