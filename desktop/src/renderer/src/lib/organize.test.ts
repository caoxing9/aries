import { describe, expect, it } from 'vitest'
import type { Agent, Workspace } from './model'
import { conversationGroups, DEFAULT_ORGANIZE, type Lists, organizedEntries, projectLists, sectionGroups } from './sidebar'

const ws = (id: string): Workspace =>
  ({ id, projectId: 'p', projectName: 'p', projectRoot: '/p', name: id, directory: `/p/${id}`, kind: 'worktree', status: '', additions: 0, deletions: 0, activityAt: '', pinned: false, archiving: false, scripts: [] }) as unknown as Workspace
const agent = (id: string, patch: Partial<Agent> = {}): Agent =>
  ({ id, workspaceId: 'w1', title: id, provider: 'claude', cwd: '/p/w1', modes: [], createdAt: `2026-01-0${id.slice(-1)}T00:00:00Z`, updatedAt: `2026-01-0${id.slice(-1)}T00:00:00Z`, status: 'idle', requiresAttention: false, archived: false, pinned: false, pending: [], lastUserMessageAt: '', ...patch }) as Agent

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
    agent('a3', { section: 'Review' }),
    agent('a4', { workspaceId: 'w2', pinned: true }),
  ]

  it('lists every conversation on its own, newest first, without the pinned and the sectioned', () => {
    const [recents] = conversationGroups(lists(all), { ...DEFAULT_ORGANIZE, mode: 'list' }, (id) => id)
    expect(recents.agents.map((a) => a.id)).toEqual(['a2', 'a1'])
  })

  it('groups by agent', () => {
    const groups = conversationGroups(lists(all), { ...DEFAULT_ORGANIZE, mode: 'agent' }, (id) => id.toUpperCase())
    expect(groups.map((g) => [g.title, g.agents.map((a) => a.id)])).toEqual([
      ['CODEX', ['a2']],
      ['CLAUDE', ['a1']],
    ])
  })

  it('keeps a section, even an empty one, and what a label puts in one made elsewhere', () => {
    const sections = sectionGroups(lists([...all, agent('a5', { section: 'Elsewhere' })]), { ...DEFAULT_ORGANIZE, sections: ['Later', 'Review'] })
    expect(sections.map((g) => [g.title, g.agents.map((a) => a.id)])).toEqual([
      ['Later', []],
      ['Review', ['a3']],
      ['Elsewhere', ['a5']],
    ])
  })

  it('shows one agent only, by project too', () => {
    const shown = projectLists(lists(all), { ...DEFAULT_ORGANIZE, agent: 'codex' })
    expect(Object.keys(shown.agents)).toEqual(['a2'])
    expect(Object.keys(shown.workspaces)).toEqual(['w1'])
  })

  it('sorts by creation or by last activity', () => {
    const touched = [agent('a1', { updatedAt: '2026-02-01T00:00:00Z' }), agent('a2')]
    const byUpdate = conversationGroups(lists(touched), { ...DEFAULT_ORGANIZE, mode: 'list' }, (id) => id)[0]
    const byCreation = conversationGroups(lists(touched), { ...DEFAULT_ORGANIZE, mode: 'list', sort: 'created' }, (id) => id)[0]
    expect(byUpdate.agents.map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(byCreation.agents.map((a) => a.id)).toEqual(['a2', 'a1'])
  })

  it('numbers Pinned, then the sections, then the rest', () => {
    const entries = organizedEntries(lists(all), [], { ...DEFAULT_ORGANIZE, mode: 'list', sections: ['Review'] }, (id) => id)
    expect(entries.map((e) => (e.kind === 'conversation' ? e.agentId : e.workspaceId))).toEqual(['a4', 'a3', 'a2', 'a1'])
  })
})
