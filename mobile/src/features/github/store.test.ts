import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const saved: Record<string, string> = {}

vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/app', () => ({ session: () => null }))
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => saved[key] ?? null,
  setItemAsync: async (key: string, value: string) => {
    saved[key] = value
  },
}))

const {
  MAX_GITHUB_ENTRIES,
  checksKey,
  clearGitHubCache,
  commentOnPr,
  diffKey,
  inboxLimit,
  inboxLoadMore,
  inboxOpened,
  listKey,
  loadDiff,
  pullRequestAct,
  setGithubTransport,
  setMine,
  useGitHub,
  viewKey,
} = await import('./store')

const ROOT = '/Users/me/aries'
const all = listKey('open', ROOT)
const own = listKey('open', ROOT, true)
const asked: { op: Record<string, unknown>; key: string }[] = []

const computer = (knowsMine: boolean) =>
  setGithubTransport(async (op, key) => {
    asked.push({ op, key })
    const mine = knowsMine && 'mine' in op && op.mine === true
    return {
      ok: true,
      value: { items: mine ? ['a'] : ['a', 'b'], local: {}, ...(mine ? { mine } : {}) },
    }
  })

describe("a project's pull requests", () => {
  beforeEach(() => {
    asked.length = 0
    clearGitHubCache()
    useGitHub.setState({ filter: { state: 'open', drafts: false }, mine: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("keeps the user's own apart from everyone's, and the choice for the next launch", async () => {
    expect(all).toBe(`repo:${ROOT}#open`)
    expect(own).toBe(`repo:${ROOT}#open:mine`)
    computer(true)
    inboxOpened(ROOT)
    await vi.waitFor(() => expect(useGitHub.getState().data[all]).toMatchObject({ ok: true }))
    setMine(true, ROOT)
    await vi.waitFor(() => expect(useGitHub.getState().data[own]).toMatchObject({ ok: true, value: { items: ['a'] } }))
    expect(useGitHub.getState().data[all]).toMatchObject({ value: { items: ['a', 'b'] } })
    expect(asked.map((a) => a.key)).toEqual([all, own])
    expect(saved['aries.githubMine']).toBe('true')
  })

  it("does not show everyone's as the user's when the computer's Aries is older", async () => {
    computer(false)
    setMine(true, ROOT)
    await vi.waitFor(() => expect(useGitHub.getState().data[own]).toBeDefined())
    expect(useGitHub.getState().data[own]).toEqual({
      ok: false,
      error: 'Update Aries on the computer to see only your pull requests',
    })
  })

  it('caps cached PR data with LRU eviction and clears cache on host switch', async () => {
    computer(true)
    for (let i = 0; i < MAX_GITHUB_ENTRIES + 3; i++) {
      loadDiff('org/repo', i)
      await vi.waitFor(() => expect(useGitHub.getState().data[diffKey('org/repo', i)]).toBeDefined(), { interval: 1 })
    }
    const data = useGitHub.getState().data
    expect(Object.keys(data)).toHaveLength(MAX_GITHUB_ENTRIES)
    expect(data[diffKey('org/repo', 0)]).toBeUndefined()
    expect(data[diffKey('org/repo', 2)]).toBeUndefined()
    expect(data[diffKey('org/repo', 3)]).toMatchObject({ ok: true })
    expect(data[diffKey('org/repo', MAX_GITHUB_ENTRIES + 2)]).toMatchObject({ ok: true })

    clearGitHubCache()
    expect(Object.keys(useGitHub.getState().data)).toHaveLength(0)
  })

  it('refreshes checks and active repo lists 4s after pullRequestAct and supports commentOnPr and inboxLoadMore', async () => {
    vi.useFakeTimers()
    computer(true)
    inboxOpened(ROOT)
    await vi.advanceTimersByTimeAsync(0)
    expect(inboxLimit('open', ROOT)).toBe(80)

    inboxLoadMore(ROOT)
    await vi.advanceTimersByTimeAsync(0)
    expect(inboxLimit('open', ROOT)).toBe(160)

    asked.length = 0
    expect(await commentOnPr('org/repo', 7, 'lgtm')).toBe(true)
    expect(asked.map((a) => a.key)).toEqual([viewKey('org/repo', 7)])

    asked.length = 0
    await pullRequestAct('org/repo', 7, 'ready')
    expect(asked.map((a) => a.key)).toEqual([viewKey('org/repo', 7)])

    await vi.advanceTimersByTimeAsync(3999)
    expect(asked.map((a) => a.key)).toEqual([viewKey('org/repo', 7)])

    await vi.advanceTimersByTimeAsync(1)
    expect(asked.map((a) => a.key)).toEqual([viewKey('org/repo', 7), checksKey('org/repo', 7), all])
  })
})
