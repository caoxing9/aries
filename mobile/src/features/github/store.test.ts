import { beforeEach, describe, expect, it, vi } from 'vitest'

const saved: Record<string, string> = {}

vi.mock('@/lib/i18n', () => ({ t: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/app', () => ({ session: () => null }))
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => saved[key] ?? null,
  setItemAsync: async (key: string, value: string) => {
    saved[key] = value
  },
}))

const { setGithubTransport } = await import('./api')
const { MAX_GITHUB_ENTRIES, clearGitHubCache, diffKey, inboxOpened, listKey, loadDiff, setMine, useGitHub } =
  await import('./store')

const ROOT = '/Users/me/aries'
const all = listKey('open', ROOT)
const own = listKey('open', ROOT, true)
const asked: { op: Record<string, unknown>; key: string }[] = []

const computer = (knowsMine: boolean) =>
  setGithubTransport(async (op, key) => {
    asked.push({ op, key })
    const mine = knowsMine && 'mine' in op && op.mine === true
    return { items: mine ? ['a'] : ['a', 'b'], local: {}, ...(mine ? { mine } : {}) }
  })

describe("a project's pull requests", () => {
  beforeEach(() => {
    asked.length = 0
    clearGitHubCache()
    useGitHub.setState({ filter: { state: 'open', drafts: false }, mine: false })
  })

  it("keeps the user's own apart from everyone's, and the choice for the next launch", async () => {
    computer(true)
    inboxOpened(ROOT)
    await vi.waitFor(() => expect(useGitHub.getState().data[all]).toMatchObject({ ok: true }))
    setMine(true, ROOT)
    await vi.waitFor(() => expect(useGitHub.getState().data[own]).toMatchObject({ ok: true, data: { items: ['a'] } }))
    expect(useGitHub.getState().data[all]).toMatchObject({ data: { items: ['a', 'b'] } })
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
})
