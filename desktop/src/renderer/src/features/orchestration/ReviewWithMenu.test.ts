import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Provider, Workspace } from '@aries/core/model'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const useSyncExternalStore = <T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T) =>
    actual.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const patched = { ...actual, useSyncExternalStore }
  return { ...patched, default: patched }
})

vi.mock('@/store/app', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/store/app')>()
  const useApp = Object.assign(
    <T>(selector?: (s: ReturnType<typeof actual.useApp.getState>) => T) =>
      selector ? selector(actual.useApp.getState()) : actual.useApp.getState(),
    actual.useApp,
  )
  return { ...actual, useApp }
})

vi.mock('../pages/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pages/store')>()
  const usePages = Object.assign(
    <T>(selector?: (s: ReturnType<typeof actual.usePages.getState>) => T) =>
      selector ? selector(actual.usePages.getState()) : actual.usePages.getState(),
    actual.usePages,
  )
  return { ...actual, usePages }
})

vi.mock('./store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store')>()
  const useOrchestration = Object.assign(
    <T>(selector?: (s: ReturnType<typeof actual.useOrchestration.getState>) => T) =>
      selector ? selector(actual.useOrchestration.getState()) : actual.useOrchestration.getState(),
    actual.useOrchestration,
  )
  return { ...actual, useOrchestration }
})

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: unknown }) => children ?? null,
  DialogContent: ({ children }: { children?: unknown }) => children ?? null,
  DialogDescription: ({ children }: { children?: unknown }) => createElement('p', null, children as never),
  DialogHeader: ({ children }: { children?: unknown }) => children ?? null,
  DialogTitle: ({ children }: { children?: unknown }) => createElement('h2', null, children as never),
}))

vi.mock('../composer/marks', () => ({
  Mark: () => null,
}))

import { useApp } from '@/store/app'
import { usePages } from '../pages/store'
import { ReviewChangesButton, SideChatDialog } from './ReviewWithMenu'
import { closeSideChatDialog, type ConfiguredAgentRole, openSideChatDialog } from './store'

const workspace: Workspace = {
  id: 'ws-1',
  projectId: 'proj-1',
  projectName: 'Repo',
  projectRoot: '/repo',
  name: 'main',
  directory: '/repo',
  kind: 'local_checkout',
  status: 'ready',
  additions: 1,
  deletions: 0,
  activityAt: '',
  pinned: false,
  archiving: false,
  scripts: [],
}

const agent: Agent = {
  id: 'a1',
  workspaceId: 'ws-1',
  title: 'Main task',
  provider: 'codex',
  cwd: '/repo',
  modes: [],
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
}

const providerWithRoles = (roles: ConfiguredAgentRole[]): Provider => ({
  id: 'codex',
  family: 'codex',
  label: 'Codex',
  status: 'ready',
  enabled: true,
  signedIn: true,
  models: [],
  defaultMode: 'auto',
  modes: [
    { id: 'read-only', label: 'Read-only', description: '' },
    { id: 'plan', label: 'Plan', description: '' },
    { id: 'auto', label: 'Auto', description: '' },
  ],
  roles,
})

describe('ReviewWithMenu shortcut copy', () => {
  afterEach(() => {
    closeSideChatDialog()
    useApp.setState({ view: { kind: 'home' }, drafting: null, agents: {}, providers: [] })
    usePages.setState({ diagnostics: {} })
  })

  it('matches backend shared-readonly default when workspace is unset and describes explicit isolated read-only roles accurately', () => {
    const setup = (roles: ConfiguredAgentRole[]) => {
      useApp.setState({
        view: { kind: 'workspace', workspaceId: workspace.id, agentId: agent.id },
        drafting: null,
        agents: { [agent.id]: agent },
        providers: [providerWithRoles(roles)],
      })
      openSideChatDialog(agent, '')
    }

    setup([
      { id: 'r-rev', name: 'auditor', provider: 'codex', shortcut: 'review', modeId: 'read-only' },
      { id: 'r-btw', name: 'quick', provider: 'codex', shortcut: 'btw', modeId: 'read-only' },
    ])
    const unsetReviewHtml = renderToStaticMarkup(createElement(ReviewChangesButton, { workspace }))
    expect(unsetReviewHtml).toContain('Review changes · @auditor (Codex · Read-only)')
    expect(unsetReviewHtml).not.toContain('isolated workspace')

    const unsetSideHtml = renderToStaticMarkup(createElement(SideChatDialog))
    expect(unsetSideHtml).toContain('Read-only side chat (/btw)')
    expect(unsetSideHtml).toContain('without modifying files')
    expect(unsetSideHtml).not.toContain('isolated copy')

    setup([
      {
        id: 'r-rev-iso',
        name: 'auditor',
        provider: 'codex',
        shortcut: 'review',
        modeId: 'plan',
        workspace: 'isolated',
      },
      {
        id: 'r-btw-iso',
        name: 'planner',
        provider: 'codex',
        shortcut: 'btw',
        modeId: 'plan',
        workspace: 'isolated',
      },
    ])
    const isoReviewHtml = renderToStaticMarkup(createElement(ReviewChangesButton, { workspace }))
    expect(isoReviewHtml).toContain('Review changes · @auditor (Codex · Plan · isolated workspace)')

    const isoSideHtml = renderToStaticMarkup(createElement(SideChatDialog))
    expect(isoSideHtml).toContain('Side chat · @planner')
    expect(isoSideHtml).toContain('Uses @planner (Plan) in an isolated copy without touching this workspace.')
    expect(isoSideHtml).toContain('Isolated')
    expect(isoSideHtml).not.toContain('Read-only side chat (/btw)')
    expect(isoSideHtml).not.toContain('without modifying files')
  })
})
