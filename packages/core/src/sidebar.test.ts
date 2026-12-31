import { describe, expect, it } from 'vitest'
import { directoryEntriesOf } from './files'
import type { Agent, Project, Workspace } from './model'
import { byRepository } from './pr'
import {
  conversationTitle,
  DEFAULT_ORGANIZE,
  groups,
  latestProjectId,
  mostUrgent,
  organizedEntries,
  pinChanges,
  projectLists,
  rowPinned,
  rowStatus,
  shownConversations,
  workspaceEntry,
  workspaceNamedBy,
  workspaceShownAgent,
  workspaceTitle,
} from './sidebar'

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Fix the tests',
  provider: 'claude',
  cwd: '/p',
  modes: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

const ws = (over: Partial<Workspace> = {}): Workspace => ({
  id: 'w1',
  projectId: 'p1',
  projectName: 'proj',
  projectRoot: '/p',
  name: 'main',
  directory: '/p',
  kind: 'local_checkout',
  status: '',
  additions: 0,
  deletions: 0,
  activityAt: '2026-01-01T00:00:00Z',
  pinned: false,
  archiving: false,
  scripts: [],
  ...over,
})

const project = (over: Partial<Project> = {}): Project => ({
  id: 'p1',
  name: 'proj',
  rootPath: '/p',
  kind: 'git',
  ...over,
})
const by = <T extends { id: string }>(...xs: T[]) => Object.fromEntries(xs.map((x) => [x.id, x]))

describe('rows', () => {
  it('marks what a conversation asks of the user, most urgent first', () => {
    expect(rowStatus(agent())).toBe('idle')
    expect(rowStatus(agent({ status: 'running' }))).toBe('running')
    expect(rowStatus(agent({ requiresAttention: true }))).toBe('done')
    expect(rowStatus(agent({ requiresAttention: true, status: 'error' }))).toBe('failed')
    expect(rowStatus(agent({ requiresAttention: true, attentionReason: 'needs_input' }))).toBe('needs-you')
    const limited = { status: 'error', continueAt: '2026-12-17T07:00:15Z' } as const
    expect(rowStatus(agent({ ...limited, requiresAttention: true }))).toBe('waiting')
    expect(rowStatus(agent(limited))).toBe('waiting')
    expect(mostUrgent(['done', 'waiting', 'idle'])).toBe('waiting')
    expect(mostUrgent(['waiting', 'running', 'failed'])).toBe('failed')
    expect(mostUrgent(['done', 'running', 'idle'])).toBe('running')
    expect(mostUrgent([])).toBe('idle')
    const p = agent({ id: 'p1', status: 'idle' })
    const child = agent({
      id: 'c1',
      parentId: 'p1',
      status: 'running',
      pending: [{ id: 'perm1', kind: 'tool', title: 'Run', description: '', actions: [] }],
      lineage: { parentAgentId: 'p1', visibility: 'supervised', role: 'worker' },
    })
    expect(rowStatus(p, by(p, child))).toBe('needs-you')
    const promoted = agent({
      id: 'c2',
      parentId: 'p1',
      createdAt: '2026-02-01T00:00:00Z',
      lineage: { parentAgentId: 'p1', visibility: 'promoted', role: 'worker' },
    })
    const entry = workspaceEntry(ws(), by(p, child, promoted))
    expect(entry.kind === 'conversations' && entry.agents.map((a) => a.id)).toEqual(['c2', 'p1'])
  })

  it('names a conversation by its first line, a given name kept', () => {
    expect(conversationTitle(agent({ title: '\n  Fix   the [shot.png] login\nmore' }))).toBe('Fix the login')
    expect(conversationTitle(agent({ title: 'Given\nname', named: true }))).toBe('Given\nname')
  })

  it("shows a workspace's conversations as rows when it has several, none for a bare project folder", () => {
    const w = ws()
    expect(workspaceEntry(w, {})).toEqual({ kind: 'none' })
    expect(workspaceEntry(w, {}, 'w1').kind).toBe('workspace')
    const one = by(agent())
    expect(workspaceEntry(w, one).kind).toBe('workspace')
    const two = by(agent(), agent({ id: 'a2', createdAt: '2026-02-01T00:00:00Z' }))
    const entry = workspaceEntry(w, two)
    expect(entry.kind === 'conversations' && entry.agents.map((a) => a.id)).toEqual(['a2', 'a1'])
    expect(workspaceEntry(w, by(agent({ pinned: true })))).toEqual({ kind: 'none' })
    expect(workspaceTitle(w, two)).toBe('Fix the tests')
  })

  it("names an automation run's worktree by its conversation, not its aries/<id> branch", () => {
    const w = ws({ name: 'aries/6e149a02-95c', branch: 'aries/6e149a02-95c', kind: 'worktree', directory: '/wt' })
    const run = agent({ title: 'Review PR 5139', scheduled: true })
    expect(workspaceShownAgent(w, by(run))).toBeUndefined()
    expect(workspaceNamedBy(w, by(run))?.id).toBe('a1')
    expect(workspaceTitle(w, by(run))).toBe('Review PR 5139')
    expect(workspaceTitle(w, {})).toBe('aries/6e149a02-95c')
  })

  it('groups the pinned first, then projects by name or as dragged', () => {
    const lists = {
      projects: by(project(), project({ id: 'p2', name: 'other', rootPath: '/o' })),
      workspaces: by(
        ws({ id: 'w1', directory: '/p/tree', activityAt: '2026-01-02T00:00:00Z' }),
        ws({
          id: 'w2',
          projectId: 'p2',
          projectRoot: '/o',
          directory: '/o/x',
          activityAt: '2026-01-03T00:00:00Z',
          pinned: true,
        }),
        ws({ id: 'w3', projectId: 'p2', projectRoot: '/o', directory: '/o/y', activityAt: '2026-01-04T00:00:00Z' }),
      ),
      agents: by(
        agent({ id: 'a1', workspaceId: 'w1' }),
        agent({ id: 'a2', workspaceId: 'w2' }),
        agent({ id: 'a3', workspaceId: 'w3' }),
      ),
      order: [],
    }
    const g = groups(lists)
    expect(g.map((x) => x.project?.id ?? 'pinned')).toEqual(['pinned', 'p2', 'p1'])
    expect(latestProjectId(lists)).toBe('p2')
    expect(g[0].workspaces.map((w) => w.id)).toEqual(['w2'])
    expect(groups({ ...lists, order: ['p1', 'p2'] }).map((x) => x.project?.id ?? 'pinned')).toEqual([
      'pinned',
      'p1',
      'p2',
    ])
    expect(organizedEntries(lists, [], DEFAULT_ORGANIZE, (id) => id)).toEqual([
      { kind: 'workspace', workspaceId: 'w2' },
      { kind: 'workspace', workspaceId: 'w3' },
      { kind: 'workspace', workspaceId: 'w1' },
    ])
    expect(organizedEntries(lists, ['pinned', 'p2'], DEFAULT_ORGANIZE, (id) => id)).toEqual([
      { kind: 'workspace', workspaceId: 'w1' },
    ])
  })

  it("leaves a schedule's runs out unless open", () => {
    const lists = {
      projects: by(project()),
      workspaces: by(ws({ directory: '/p/run' })),
      agents: by(agent({ scheduled: true })),
      order: [],
    }
    expect(groups(lists)[0].workspaces).toEqual([])
    expect(groups({ ...lists, open: 'w1' })[0].workspaces.map((w) => w.id)).toEqual(['w1'])
  })

  it('by creation, activity does not move a workspace', () => {
    const lists = {
      projects: by(project(), project({ id: 'p2', name: 'other', rootPath: '/o' })),
      workspaces: by(
        ws({ id: 'w1', directory: '/p/a', activityAt: '2026-01-02T00:00:00Z' }),
        ws({ id: 'w2', directory: '/p/b', activityAt: '2026-01-05T00:00:00Z' }),
        ws({ id: 'w3', projectId: 'p2', projectRoot: '/o', directory: '/o/x', activityAt: '2026-01-09T00:00:00Z' }),
      ),
      agents: by(
        agent({ id: 'a1', workspaceId: 'w1', createdAt: '2026-01-04T00:00:00Z' }),
        agent({ id: 'a1b', workspaceId: 'w1', createdAt: '2026-01-06T00:00:00Z' }),
        agent({ id: 'a2', workspaceId: 'w2', createdAt: '2026-01-03T00:00:00Z' }),
        agent({ id: 'a3', workspaceId: 'w3', createdAt: '2026-01-01T00:00:00Z' }),
      ),
      order: [],
    }
    const shape = (g: ReturnType<typeof groups>) => g.map((x) => [x.project?.id, x.workspaces.map((w) => w.id)])
    expect(shape(groups(lists))).toEqual([
      ['p2', ['w3']],
      ['p1', ['w2', 'w1']],
    ])
    expect(shape(groups({ ...lists, sort: 'created' }))).toEqual([
      ['p2', ['w3']],
      ['p1', ['w1', 'w2']],
    ])
  })

  it('keeps every project in its place whichever one was used last', () => {
    const used = (first: string, second: string) => ({
      projects: by(project({ name: 'beta' }), project({ id: 'p2', name: 'alpha', rootPath: '/o' })),
      workspaces: by(
        ws({ id: 'w1', activityAt: first }),
        ws({ id: 'w2', projectId: 'p2', projectRoot: '/o', directory: '/o', activityAt: second }),
      ),
      agents: by(
        agent({ id: 'a1', workspaceId: 'w1', createdAt: first }),
        agent({ id: 'a2', workspaceId: 'w2', createdAt: second }),
      ),
    })
    const early = '2026-01-01T00:00:00Z'
    const late = '2026-01-09T00:00:00Z'
    const places = (order: string[], sort: 'updated' | 'created') =>
      [used(early, late), used(late, early)].map((l) => groups({ ...l, order, sort }).map((g) => g.project?.id))
    for (const sort of ['updated', 'created'] as const) {
      expect(places([], sort)).toEqual([
        ['p2', 'p1'],
        ['p2', 'p1'],
      ])
      expect(places(['p1', 'p2'], sort)).toEqual([
        ['p1', 'p2'],
        ['p1', 'p2'],
      ])
      expect(places(['p1'], sort)).toEqual([
        ['p2', 'p1'],
        ['p2', 'p1'],
      ])
    }
    expect(latestProjectId(used(early, late))).toBe('p2')
    expect(latestProjectId(used(late, early))).toBe('p1')
  })

  it("orders a workspace's conversations by the chosen sort", () => {
    const w = ws()
    const agents = by(
      agent({ id: 'old', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-09T00:00:00Z' }),
      agent({ id: 'new', createdAt: '2026-01-05T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
      agent({ id: 'asked', createdAt: '2026-01-03T00:00:00Z', lastUserMessageAt: '2026-01-10T00:00:00Z' }),
    )
    const ids = (sort?: 'updated' | 'created') => {
      const entry = workspaceEntry(w, agents, undefined, sort)
      return entry.kind === 'conversations' ? entry.agents.map((a) => a.id) : []
    }
    expect(ids()).toEqual(['asked', 'old', 'new'])
    expect(ids('updated')).toEqual(['asked', 'old', 'new'])
    expect(ids('created')).toEqual(['new', 'asked', 'old'])
    const lists = { projects: {}, workspaces: by(w), agents, order: [] }
    const opened = (sort: 'updated' | 'created') =>
      organizedEntries({ ...lists, sort }, [], { ...DEFAULT_ORGANIZE, sort }, (id) => id).map((e) =>
        e.kind === 'conversation' ? e.agentId : e.workspaceId,
      )
    expect(opened('updated')).toEqual(['asked', 'old', 'new'])
    expect(opened('created')).toEqual(['new', 'asked', 'old'])
  })

  it('orders the conversations pinned on their own by the chosen sort', () => {
    const lists = {
      projects: {},
      workspaces: by(ws()),
      agents: by(
        agent({ id: 'old', pinned: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-09T00:00:00Z' }),
        agent({ id: 'new', pinned: true, createdAt: '2026-01-05T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
      ),
      order: [],
    }
    const pinned = (sort: 'updated' | 'created') => groups({ ...lists, sort })[0].conversations.map((a) => a.id)
    expect(pinned('updated')).toEqual(['old', 'new'])
    expect(pinned('created')).toEqual(['new', 'old'])
  })
})

describe('pinning a row', () => {
  it('pins the conversation a workspace row shows, not the workspace', () => {
    const a = agent()
    expect(pinChanges({ agent: a, workspace: ws() }, true)).toEqual({ agents: [['a1', true]], workspaces: [] })
  })

  it('pins a workspace with no conversation as a workspace', () => {
    expect(pinChanges({ workspace: ws() }, true)).toEqual({ agents: [], workspaces: [['w1', true]] })
  })

  it('unpins whatever put the row under Pinned, its workspace included', () => {
    expect(pinChanges({ agent: agent(), workspace: ws({ pinned: true }) }, false)).toEqual({
      agents: [],
      workspaces: [['w1', false]],
    })
    expect(pinChanges({ agent: agent({ pinned: true }), workspace: ws() }, false)).toEqual({
      agents: [['a1', false]],
      workspaces: [],
    })
  })

  it('a later conversation in the project folder is not pinned by an earlier one', () => {
    const first = agent({ id: 'a1', pinned: true, updatedAt: '2026-01-03T00:00:00Z' })
    const later = agent({ id: 'a2', title: 'Later', createdAt: '2026-01-02T00:00:00Z' })
    const g = groups({ projects: by(project()), workspaces: by(ws()), agents: by(first, later), order: [] })
    expect(g[0].project).toBeUndefined()
    expect(g[0].conversations.map((a) => a.id)).toEqual(['a1'])
    expect(g[0].workspaces).toEqual([])
    expect(workspaceEntry(g[1].workspaces[0], by(first, later))).toMatchObject({ kind: 'workspace' })
    expect(workspaceShownAgent(g[1].workspaces[0], by(first, later))?.id).toBe('a2')
    expect(workspaceTitle(g[1].workspaces[0], by(first, later))).toBe('Later')
    expect(rowPinned({ agent: later, workspace: g[1].workspaces[0] })).toBe(false)
  })
})

describe('shownConversations and projectLists index reuse', () => {
  it('filters archived, supervised, archiving, hidden scheduled runs, and provider correctly', () => {
    const wNormal = ws({ id: 'w1' })
    const wArchiving = ws({ id: 'w2', archiving: true })
    const wScheduled = ws({ id: 'w3' })
    const a1 = agent({ id: 'a1', workspaceId: 'w1', provider: 'claude' })
    const a2 = agent({ id: 'a2', workspaceId: 'w1', provider: 'codex' })
    const aArchived = agent({ id: 'a3', workspaceId: 'w1', archived: true })
    const aWorker = agent({
      id: 'a4',
      workspaceId: 'w1',
      parentId: 'a1',
      lineage: { parentAgentId: 'a1', visibility: 'supervised', role: 'worker' },
    })
    const aArchiving = agent({ id: 'a5', workspaceId: 'w2' })
    const aSched = agent({ id: 'a6', workspaceId: 'w3', scheduled: true, provider: 'claude' })
    const lists = {
      projects: by(project()),
      workspaces: by(wNormal, wArchiving, wScheduled),
      agents: by(a1, a2, aArchived, aWorker, aArchiving, aSched),
      order: [],
    }

    expect(
      shownConversations(lists, DEFAULT_ORGANIZE)
        .map((a) => a.id)
        .sort(),
    ).toEqual(['a1', 'a2'])
    expect(shownConversations(lists, { ...DEFAULT_ORGANIZE, agent: 'codex' }).map((a) => a.id)).toEqual(['a2'])
    expect(
      shownConversations({ ...lists, open: 'w3' }, DEFAULT_ORGANIZE)
        .map((a) => a.id)
        .sort(),
    ).toEqual(['a1', 'a2', 'a6'])

    const filtered = projectLists(lists, { ...DEFAULT_ORGANIZE, agent: 'codex' })
    expect(Object.keys(filtered.agents)).toEqual(['a2'])
    expect(Object.keys(filtered.workspaces)).toEqual(['w1'])

    const filteredAgain = projectLists(lists, { ...DEFAULT_ORGANIZE, agent: 'codex' })
    expect(filteredAgain.agents).toBe(filtered.agents)
    expect(filteredAgain.workspaces).toBe(filtered.workspaces)

    const tieAgents = by(
      agent({ id: 'older', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
      agent({ id: 'newer', createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
    )
    expect(workspaceShownAgent(wNormal, tieAgents)?.id).toBe('newer')

    const entries = directoryEntriesOf([
      { name: 'file10.ts', path: './file10.ts', kind: 'file', size: 1 },
      { name: 'file2.ts', path: './file2.ts', kind: 'file', size: 1 },
      { name: 'dirB', path: './dirB', kind: 'directory', size: 0 },
      { name: 'dirA', path: './dirA', kind: 'directory', size: 0 },
    ])
    expect(entries.map((e) => e.name)).toEqual(['dirA', 'dirB', 'file2.ts', 'file10.ts'])

    const groupedPrs = byRepository({ 'Org/Local': '/p/local' }, [
      {
        repo: 'org/remote',
        number: 1,
        title: 'r1',
        url: '',
        draft: false,
        author: 'a',
        updatedAt: '2026-02-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        state: 'open',
        labels: [],
        reviewRequested: false,
      },
      {
        repo: 'org/local',
        number: 2,
        title: 'l1',
        url: '',
        draft: false,
        author: 'a',
        updatedAt: '2026-01-02T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        state: 'open',
        labels: [],
        reviewRequested: false,
      },
    ])
    expect(groupedPrs.map(([repo]) => repo)).toEqual(['org/local', 'org/remote'])
  })
})
