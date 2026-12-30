import { beforeEach, describe, expect, it } from 'vitest'
import type { Agent, Project, Workspace } from '@aries/core/model'
import { focusLists, toggleFocus, useFocus } from './focus'

const agent = (id: string, workspaceId: string, over: Partial<Agent> = {}): Agent => ({
  id,
  title: id,
  provider: 'claude',
  cwd: '/',
  modes: [],
  createdAt: '2026-12-18T00:00:00Z',
  updatedAt: '2026-12-18T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '2026-12-18T00:00:00Z',
  workspaceId,
  ...over,
})

const workspace = (id: string, projectId: string): Workspace =>
  ({
    id,
    projectId,
    projectName: projectId,
    projectRoot: `/${projectId}`,
    name: id,
    directory: `/${projectId}`,
  }) as Workspace

const project = (id: string): Project => ({ id, name: id, rootPath: `/${id}`, kind: 'git' })

const agents = {
  ask: agent('ask', 'wa', { pending: [{ id: 'p', kind: 'permission', title: 'Run' } as Agent['pending'][number]] }),
  run: agent('run', 'wa', { status: 'running' }),
  done: agent('done', 'wa', { requiresAttention: true, updatedAt: '2026-12-18T02:00:00Z' }),
  read: agent('read', 'wa'),
  gone: agent('gone', 'wa', { archived: true }),
  other: agent('other', 'wb', { pending: [{ id: 'q', kind: 'permission', title: 'Run' } as Agent['pending'][number]] }),
}
const workspaces = { wa: workspace('wa', 'a'), wb: workspace('wb', 'b') }

const lists = { agents, workspaces, projects: { a: project('a'), b: project('b') }, order: [] }

describe('focus mode', () => {
  beforeEach(() => useFocus.setState({ on: false }))

  it("lists every project's conversations, by what each asks of you", () => {
    const { needs, running, done, rest } = focusLists(lists)
    expect(needs.map((a) => a.id).sort()).toEqual(['ask', 'other'])
    expect(running.map((a) => a.id)).toEqual(['run'])
    expect(done.map((a) => a.id)).toEqual(['done'])
    expect(rest.map((a) => a.id)).toEqual(['read'])
  })

  it('puts the latest conversation first, whichever project it is in', () => {
    const later = { ...agents, other: { ...agents.other, updatedAt: '2026-12-18T03:00:00Z' } }
    expect(focusLists({ ...lists, agents: later }).needs.map((a) => a.id)).toEqual(['other', 'ask'])
  })

  it('is entered and left by the same toggle', () => {
    toggleFocus()
    expect(useFocus.getState().on).toBe(true)
    toggleFocus()
    expect(useFocus.getState().on).toBe(false)
  })
})
