import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Workspace } from '@aries/core/model'
import { client, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { usePanes } from '../tabs/store'
import { PR_FOLD_LINES, shouldFoldPrDiff } from './PullRequestView'
import {
  act,
  type Answer,
  diffKey,
  dockPrToPanel,
  fetchOp,
  localRoot,
  markSeen,
  NO_FILTERS,
  openPullRequestInApp,
  popPrHistory,
  PR_PANEL,
  promotePrToTab,
  pruneInboxData,
  refreshRepoPrs,
  repoKey,
  resetInboxCache,
  sendPrPromptToAgent,
  setMine,
  useInbox,
  viewKey,
} from './store'

const workspace: Workspace = {
  id: 'ws-1',
  projectId: 'proj-1',
  projectName: 'aries',
  projectRoot: '/Users/me/aries',
  name: 'main',
  kind: 'directory',
  status: '',
  directory: '/Users/me/aries',
  additions: 0,
  deletions: 0,
  activityAt: '2026-12-01T00:00:00Z',
  pinned: false,
  archiving: false,
  labels: [],
  scripts: [],
}

const agent: Agent = {
  id: 'agent-1',
  workspaceId: 'ws-1',
  provider: 'claude',
  cwd: '/Users/me/aries',
  title: 'Fix PR UX',
  status: 'idle',
  archived: false,
  pinned: false,
  requiresAttention: false,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  lastUserMessageAt: '2026-12-01T00:00:00Z',
  modes: [],
  pending: [],
}

describe('github PR navigation and store', () => {
  beforeEach(() => {
    useApp.setState({
      conn: { status: 'connecting', attempt: 0 },
      workspaces: { [workspace.id]: workspace },
      agents: { [agent.id]: agent },
      projects: {},
      view: { kind: 'workspace', workspaceId: workspace.id, agentId: agent.id },
      drafting: null,
      drafts: {},
      returnTo: null,
    })
    useLayout.setState({
      explorerOpen: false,
      explorerTabs: [],
      explorerTab: null,
      right: null,
    })
    usePanes.setState({ shown: {} })
    useInbox.setState({
      data: {},
      loading: {},
      filters: NO_FILTERS,
      selected: null,
      limits: {},
      seen: {},
      panelPr: null,
      panelHistory: [],
    })
  })

  it('opens PR links from chat in the right Explorer panel and tracks history', () => {
    openPullRequestInApp({
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'checks',
      url: 'https://github.com/caoxing9/aries/pull/198/checks',
    })
    expect(useLayout.getState().explorerOpen).toBe(true)
    expect(useLayout.getState().explorerTab).toBe(PR_PANEL)
    expect(useLayout.getState().explorerTabs).toContain(PR_PANEL)
    expect(useInbox.getState().panelPr).toMatchObject({
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'checks',
      agentId: agent.id,
      workspaceId: workspace.id,
    })
    expect(useInbox.getState().panelHistory).toHaveLength(0)

    openPullRequestInApp({
      repo: 'caoxing9/aries',
      number: 199,
      url: 'https://github.com/caoxing9/aries/pull/199',
    })
    expect(useInbox.getState().panelPr).toMatchObject({ repo: 'caoxing9/aries', number: 199 })
    expect(useInbox.getState().panelHistory.map((p) => p.number)).toEqual([198])

    popPrHistory()
    expect(useInbox.getState().panelPr).toMatchObject({ repo: 'caoxing9/aries', number: 198 })
    expect(useInbox.getState().panelHistory).toHaveLength(0)
  })

  it('promotes the side panel PR into a workspace tab and docks it back', () => {
    openPullRequestInApp({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://github.com/caoxing9/aries/pull/198',
    })
    promotePrToTab(workspace.directory, 'code')
    expect(usePanes.getState().shown[workspace.directory]).toMatchObject({
      kind: 'pr',
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'code',
    })
    expect(useLayout.getState().explorerTabs).not.toContain(PR_PANEL)

    openPullRequestInApp({
      repo: 'caoxing9/aries',
      number: 201,
      tab: 'code',
      url: 'https://github.com/caoxing9/aries/pull/201/files',
    })
    expect(usePanes.getState().shown[workspace.directory]).toMatchObject({
      kind: 'pr',
      repo: 'caoxing9/aries',
      number: 201,
      tab: 'code',
    })

    dockPrToPanel({ repo: 'caoxing9/aries', number: 201, tab: 'code' }, workspace.directory, {
      agentId: agent.id,
      workspaceId: workspace.id,
    })
    expect(usePanes.getState().shown[workspace.directory]).toBeUndefined()
    expect(useLayout.getState().explorerTab).toBe(PR_PANEL)
    expect(useInbox.getState().panelPr).toMatchObject({ repo: 'caoxing9/aries', number: 201, tab: 'code' })
  })

  it('opens PR links directly in a workspace tab when the window is too narrow for the Explorer', () => {
    const prevWindow = globalThis.window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerWidth: 760 },
    })
    try {
      openPullRequestInApp({
        repo: 'caoxing9/aries',
        number: 202,
        url: 'https://github.com/caoxing9/aries/pull/202',
      })
      expect(usePanes.getState().shown[workspace.directory]).toMatchObject({
        kind: 'pr',
        repo: 'caoxing9/aries',
        number: 202,
      })
      expect(useLayout.getState().explorerTabs).not.toContain(PR_PANEL)
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow })
    }
  })

  it('selects visible PRs inside Inbox and opens non-inbox PRs on the standalone page', () => {
    useApp.setState({ view: { kind: 'page', page: 'inbox' } })
    useInbox.setState({
      data: {
        'inbox:open': {
          ok: true,
          value: {
            items: [
              {
                repo: 'caoxing9/aries',
                number: 198,
                title: 'Format',
                url: 'https://github.com/caoxing9/aries/pull/198',
                draft: false,
                author: 'me',
                updatedAt: '2026-12-01T00:00:00Z',
                createdAt: '2026-12-01T00:00:00Z',
                state: 'open',
                labels: [],
                reviewRequested: false,
              },
            ],
            local: {},
          },
        },
      },
    })

    openPullRequestInApp({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://github.com/caoxing9/aries/pull/198',
    })
    expect(useApp.getState().view).toEqual({ kind: 'page', page: 'inbox' })
    expect(useInbox.getState().selected).toEqual(['caoxing9/aries', 198])

    openPullRequestInApp({
      repo: 'other/repo',
      number: 42,
      tab: 'code',
      url: 'https://github.com/other/repo/pull/42/files',
    })
    expect(useApp.getState().view).toEqual({
      kind: 'page',
      page: 'pull-request',
      params: {
        repo: 'other/repo',
        number: '42',
        tab: 'code',
        url: 'https://github.com/other/repo/pull/42/files',
        from: 'inbox',
      },
    })
  })

  it('fills the active conversation composer on Ask / Fix with agent instead of leaving the chat', () => {
    useApp.setState({ drafts: { [agent.id]: 'Please check this:' } })
    usePanes.setState({ shown: { [workspace.directory]: { kind: 'pr', repo: 'caoxing9/aries', number: 198 } } })

    sendPrPromptToAgent('About pull request https://github.com/caoxing9/aries/pull/198 (Test): ', 'caoxing9/aries', {
      agentId: agent.id,
      workspaceId: workspace.id,
    })

    expect(useApp.getState().drafts[agent.id]).toBe(
      'Please check this:\n\nAbout pull request https://github.com/caoxing9/aries/pull/198 (Test): ',
    )
    expect(usePanes.getState().shown[workspace.directory]).toBeUndefined()
    expect(useApp.getState().view).toEqual({ kind: 'workspace', workspaceId: workspace.id, agentId: agent.id })
  })

  it('defers read ops while connecting, errors when closed, and drops stale responses across host switches', async () => {
    const req = vi.spyOn(client, 'request')
    try {
      const whileConnecting = await fetchOp({ op: 'view', repo: 'caoxing9/aries', number: 198 })
      expect(whileConnecting).toBe(false)
      expect(req).not.toHaveBeenCalled()
      expect(useInbox.getState().data[viewKey('caoxing9/aries', 198)]).toBeUndefined()

      useApp.setState({ conn: { status: 'closed', error: 'lost', retryInMs: 1000 } })
      const whileClosed = await fetchOp({ op: 'view', repo: 'caoxing9/aries', number: 198 })
      expect(whileClosed).toBe(false)
      expect(req).not.toHaveBeenCalled()
      expect(useInbox.getState().data[viewKey('caoxing9/aries', 198)]).toEqual({
        ok: false,
        error: 'Not connected',
      })

      useApp.setState({ conn: { status: 'open', hostname: 'host-a', version: '1' } })
      let resolveStale!: (v: Record<string, unknown>) => void
      req.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveStale = resolve
          }),
      )
      const inFlight = fetchOp({ op: 'view', repo: 'caoxing9/aries', number: 200 })
      resetInboxCache(false)
      resolveStale({ number: 200, title: 'From old host' })
      expect(await inFlight).toBe(false)
      expect(useInbox.getState().data[viewKey('caoxing9/aries', 200)]).toBeUndefined()
    } finally {
      req.mockRestore()
    }
  })

  it('keeps cached PR data when a background stale-while-revalidate refresh fails', async () => {
    const key = viewKey('caoxing9/aries', 198)
    const cached = { ok: true as const, value: { number: 198, title: 'Cached PR' } }
    useInbox.setState({ data: { [key]: cached } })
    useApp.setState({ conn: { status: 'open', hostname: 'test', version: '1' } })

    const req = vi.spyOn(client, 'request').mockRejectedValueOnce(new Error('offline'))
    try {
      const ok = await fetchOp({ op: 'view', repo: 'caoxing9/aries', number: 198 }, { keepOnError: true })
      expect(ok).toBe(false)
      expect(req).toHaveBeenCalledWith(
        'github.run.request',
        { op: 'view', repo: 'caoxing9/aries', number: 198 },
        90_000,
      )
      expect(useInbox.getState().data[key]).toEqual(cached)
    } finally {
      req.mockRestore()
    }
  })

  it("keeps a folder's own pull requests apart from everyone's", async () => {
    const root = workspace.directory
    useApp.setState({ conn: { status: 'open', hostname: 'test', version: '1' } })
    const req = vi.spyOn(client, 'request').mockImplementation(async (_type, body) => ({
      items: body?.mine ? ['a'] : ['a', 'b'],
    }))
    try {
      refreshRepoPrs(root, 'open')
      refreshRepoPrs(root, 'open', true)
      await vi.waitFor(() => expect(Object.keys(useInbox.getState().data)).toHaveLength(2))
      expect(req.mock.calls.map(([type, body]) => [type, body?.mine])).toEqual([
        ['github.run.request', false],
        ['github.run.request', true],
      ])
      const { data } = useInbox.getState()
      expect(data[repoKey(root, 'open')]).toEqual({ ok: true, value: { items: ['a', 'b'] } })
      expect(data[repoKey(root, 'open', true)]).toEqual({ ok: true, value: { items: ['a'] } })
    } finally {
      req.mockRestore()
    }
  })

  it('evicts oldest PR diff entries beyond LRU cap while protecting inbox and active PR', () => {
    const ok: Answer = { ok: true, value: { files: [], truncated: false } }
    const data: Record<string, Answer> = { 'inbox:open': ok }
    for (let i = 1; i <= 14; i++) {
      data[diffKey('org/repo', i)] = ok
    }
    const protectedKeys = new Set([diffKey('org/repo', 1)])
    const pruned = pruneInboxData(data, protectedKeys)
    expect('inbox:open' in pruned).toBe(true)
    expect(diffKey('org/repo', 1) in pruned).toBe(true)
    expect(diffKey('org/repo', 2) in pruned).toBe(false)
    expect(diffKey('org/repo', 5) in pruned).toBe(false)
    expect(diffKey('org/repo', 6) in pruned).toBe(true)
    expect(diffKey('org/repo', 14) in pruned).toBe(true)
  })

  it('auto-folds PullRequestView Code files exceeding the 800-line threshold unless overridden', () => {
    const small = {
      path: 'small.ts',
      hunks: [
        {
          oldStart: 1,
          oldCount: 2,
          newStart: 1,
          newCount: 2,
          header: '',
          lines: Array(10).fill({ kind: 'add', content: 'x' }),
        },
      ],
    }
    const large = {
      path: 'large.ts',
      hunks: [
        {
          oldStart: 1,
          oldCount: PR_FOLD_LINES + 1,
          newStart: 1,
          newCount: PR_FOLD_LINES + 1,
          header: '',
          lines: Array(PR_FOLD_LINES + 1).fill({ kind: 'add', content: 'x' }),
        },
      ],
    }
    expect(shouldFoldPrDiff(small)).toBe(false)
    expect(shouldFoldPrDiff(large)).toBe(true)
    expect(shouldFoldPrDiff(large, { 'large.ts': false })).toBe(false)
  })

  it('delegates seen, mine, localRoot, and host-switch reset cleanly through the core GitHub store', () => {
    useInbox.setState({
      data: {
        'inbox:open': {
          ok: true,
          value: { items: [], local: { 'Caoxing9/Aries': '/Users/me/aries' } },
        },
      },
      limits: { 'inbox:open': 160 },
      selected: ['caoxing9/aries', 198],
      panelPr: { repo: 'caoxing9/aries', number: 198, openedAt: 1 },
      panelHistory: [{ repo: 'caoxing9/aries', number: 197, openedAt: 0 }],
    })
    expect(localRoot('caoxing9/aries')).toBe('/Users/me/aries')

    markSeen([
      {
        repo: 'caoxing9/aries',
        number: 198,
        title: 'Test',
        url: '',
        draft: false,
        author: 'me',
        updatedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        state: 'open',
        labels: [],
        reviewRequested: false,
      },
    ])
    expect(useInbox.getState().seen['caoxing9/aries#198']).toBe('2026-12-01T00:00:00Z')

    setMine(true)
    expect(useInbox.getState().mine).toBe(true)
    setMine(false)
    expect(useInbox.getState().mine).toBe(false)

    resetInboxCache(false)
    expect(useInbox.getState().data).toEqual({})
    expect(useInbox.getState().limits).toEqual({})
    expect(useInbox.getState().selected).toBeNull()
    expect(useInbox.getState().panelPr).toBeNull()
    expect(useInbox.getState().panelHistory).toEqual([])
  })

  it('does not fan out repo list refreshes on act() for cached repo:* entries', async () => {
    useApp.setState({ conn: { status: 'open', hostname: 'local', version: '1' } })
    useInbox.setState({
      data: {
        'inbox:open': { ok: true, value: { items: [] } },
        [repoKey('/Users/me/repo-a', 'open', false)]: { ok: true, value: { items: [] } },
        [repoKey('/Users/me/repo-b', 'merged', true)]: { ok: true, value: { items: [] } },
      },
    })
    const ops: Record<string, unknown>[] = []
    const req = vi.spyOn(client, 'request').mockImplementation(async (_type, body) => {
      ops.push((body ?? {}) as Record<string, unknown>)
      return { ok: true, items: [] }
    })
    try {
      act('caoxing9/aries', 198, 'ready')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ops.some((op) => op.op === 'act')).toBe(true)
      expect(ops.some((op) => op.op === 'checks')).toBe(true)
      expect(ops.some((op) => op.op === 'inbox')).toBe(true)
      expect(ops.some((op) => op.op === 'repo')).toBe(false)
    } finally {
      req.mockRestore()
    }
  })
})
