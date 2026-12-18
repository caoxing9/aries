import { beforeEach, describe, expect, it } from 'vitest'
import type { Agent, Project, Workspace } from '@aries/core/model'
import { useApp } from './app'
import { agentsInFocus, enterFocus, exitFocus, focusLists, inFocus, toggleFocus, useFocus } from './focus'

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

describe('focus mode', () => {
  beforeEach(() => {
    useApp.setState({ agents, workspaces, projects: { a: project('a'), b: project('b') } })
    exitFocus()
  })

  it("lists only the project's conversations, by what each asks of you", () => {
    const lists = focusLists('a', agents, workspaces)
    expect(lists.needs.map((a) => a.id)).toEqual(['ask'])
    expect(lists.running.map((a) => a.id)).toEqual(['run'])
    expect(lists.done.map((a) => a.id)).toEqual(['done'])
    expect(lists.rest.map((a) => a.id)).toEqual(['read'])
  })

  it('lets every conversation through out of focus, only its project in it', () => {
    expect(inFocus(agents.other)).toBe(true)
    enterFocus('a')
    expect(inFocus(agents.ask)).toBe(true)
    expect(inFocus(agents.other)).toBe(false)
    expect(Object.keys(agentsInFocus(agents))).not.toContain('other')
  })

  it('is entered and left by the same toggle', () => {
    useApp.setState({ view: { kind: 'workspace', workspaceId: 'wb', agentId: 'other' } })
    toggleFocus()
    expect(useFocus.getState().projectId).toBe('b')
    toggleFocus()
    expect(useFocus.getState().projectId).toBeNull()
  })

  it('lets everything through when the project in focus is gone', () => {
    enterFocus('a')
    useApp.setState({ projects: { b: project('b') } })
    expect(inFocus(agents.other)).toBe(true)
  })
})
