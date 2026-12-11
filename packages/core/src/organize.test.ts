import { describe, expect, it } from 'vitest'
import type { Agent, Workspace } from './model'
import { conversationGroups, DEFAULT_ORGANIZE, type Lists, organizedEntries, projectLists } from './sidebar'

const ws = (id: string): Workspace =>
  ({
    id,
    projectId: 'p',
    projectName: 'p',
    projectRoot: '/p',
    name: id,
    directory: `/p/${id}`,
    kind: 'worktree',
    status: '',
    additions: 0,
    deletions: 0,
    activityAt: '',
    pinned: false,
    archiving: false,
    scripts: [],
  }) as unknown as Workspace
const agent = (id: string, patch: Partial<Agent> = {}): Agent =>
  ({
    id,
    workspaceId: 'w1',
    title: id,
    provider: 'claude',
    cwd: '/p/w1',
    modes: [],
    createdAt: `2026-01-0${id.slice(-1)}T00:00:00Z`,
    updatedAt: `2026-01-0${id.slice(-1)}T00:00:00Z`,
    status: 'idle',
    requiresAttention: false,
    archived: false,
    pinned: false,
    pending: [],
    lastUserMessageAt: '',
    ...patch,
  }) as Agent

const lists = (agents: Agent[]): Lists => ({
  projects: { p: { id: 'p', name: 'p', rootPath: '/p', kind: 'git' } },
  workspaces: { w1: ws('w1'), w2: ws('w2') },
  agents: Object.fromEntries(agents.map((a) => [a.id, a])),
  order: [],
})

describe('organizing the sidebar', () => {
  const all = [
    agent('a1'),
    agent('a2', { provider: 'codex' }),
    agent('a3'),
    agent('a4', { workspaceId: 'w2', pinned: true }),
  ]

  it('lists every conversation on its own, newest first, without the pinned', () => {
    const [recents] = conversationGroups(lists(all), { ...DEFAULT_ORGANIZE, mode: 'list' }, (id) => id)
    expect(recents.agents.map((a) => a.id)).toEqual(['a3', 'a2', 'a1'])
  })

  it('groups by agent', () => {
    const groups = conversationGroups(lists(all), { ...DEFAULT_ORGANIZE, mode: 'agent' }, (id) => id.toUpperCase())
    expect(groups.map((g) => [g.title, g.agents.map((a) => a.id)])).toEqual([
      ['CLAUDE', ['a3', 'a1']],
      ['CODEX', ['a2']],
    ])
  })

  it("groups by the user's own groups, wherever the conversations' folders are", () => {
    const grouping = [
      { id: 'g1', name: 'Acme' },
      { id: 'g2', name: 'Empty' },
    ]
    // a3 is in w1, a5 in w2: one customer across two folders. a1's group is gone.
    const shown = [
      agent('a1', { group: 'gone' }),
      agent('a2', { provider: 'codex' }),
      agent('a3', { group: 'g1' }),
      agent('a4', { workspaceId: 'w2', pinned: true }),
      agent('a5', { workspaceId: 'w2', group: 'g1' }),
    ]
    const organize = { ...DEFAULT_ORGANIZE, mode: 'group' as const }
    const groups = conversationGroups(lists(shown), organize, (id) => id, grouping)
    expect(groups.map((g) => [g.key, g.title, g.agents.map((a) => a.id)])).toEqual([
      ['group:g1', 'Acme', ['a5', 'a3']],
      ['group:g2', 'Empty', []],
      ['ungrouped', 'Ungrouped', ['a2', 'a1']],
    ])
    const entries = organizedEntries(lists(shown), ['group:g1'], organize, (id) => id, grouping)
    expect(entries.map((e) => (e.kind === 'conversation' ? e.agentId : e.workspaceId))).toEqual(['a4', 'a2', 'a1'])
  })

  it('shows one agent only, by project too', () => {
    const shown = projectLists(lists(all), { ...DEFAULT_ORGANIZE, agent: 'codex' })
    expect(Object.keys(shown.agents)).toEqual(['a2'])
    expect(Object.keys(shown.workspaces)).toEqual(['w1'])
  })

  it('sorts by creation or by last activity', () => {
    const touched = [agent('a1', { updatedAt: '2026-02-01T00:00:00Z' }), agent('a2')]
    const byUpdate = conversationGroups(lists(touched), { ...DEFAULT_ORGANIZE, mode: 'list' }, (id) => id)[0]
    const byCreation = conversationGroups(
      lists(touched),
      { ...DEFAULT_ORGANIZE, mode: 'list', sort: 'created' },
      (id) => id,
    )[0]
    expect(byUpdate.agents.map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(byCreation.agents.map((a) => a.id)).toEqual(['a2', 'a1'])
  })

  it('numbers Pinned, then the rest', () => {
    const entries = organizedEntries(lists(all), [], { ...DEFAULT_ORGANIZE, mode: 'list' }, (id) => id)
    expect(entries.map((e) => (e.kind === 'conversation' ? e.agentId : e.workspaceId))).toEqual([
      'a4',
      'a3',
      'a2',
      'a1',
    ])
  })
})
