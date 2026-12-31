import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'

const recordedHooks = vi.hoisted(() => [] as string[])

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const wrap = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: Parameters<T>) => {
      recordedHooks.push(name)
      return fn(...args)
    }) as T
  const useSyncExternalStore = <T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ) => {
    recordedHooks.push('useSyncExternalStore')
    return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot)
  }
  const patched = {
    ...actual,
    useState: wrap('useState', actual.useState),
    useEffect: wrap('useEffect', actual.useEffect),
    useMemo: wrap('useMemo', actual.useMemo),
    useCallback: wrap('useCallback', actual.useCallback),
    useRef: wrap('useRef', actual.useRef),
    useSyncExternalStore,
  }
  return { ...patched, default: patched }
})

vi.mock('@/store/app', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/store/app')>()
  const useApp = Object.assign(
    <T>(selector?: (s: ReturnType<typeof actual.useApp.getState>) => T) =>
      selector ? selector(actual.useApp.getState()) : actual.useApp.getState(),
    actual.useApp,
  )
  return {
    ...actual,
    useApp,
    loadTimeline: vi.fn(),
  }
})

vi.mock('../composer/marks', () => ({
  Mark: () => null,
}))
vi.mock('../timeline/Timeline', () => ({
  Timeline: () => null,
}))
vi.mock('../agent/PermissionCard', () => ({
  PermissionCard: () => null,
}))
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: unknown }) => children ?? null,
  DropdownMenuTrigger: ({ children }: { children?: unknown }) => children ?? null,
  DropdownMenuContent: ({ children }: { children?: unknown }) => children ?? null,
  DropdownMenuItem: ({ children }: { children?: unknown }) => children ?? null,
  DropdownMenuLabel: ({ children }: { children?: unknown }) => children ?? null,
}))

import { useApp } from '@/store/app'
import { WorkerView } from './WorkerView'

const makeAgent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'ws-1',
  title: 'Main task',
  provider: 'claude',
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
  ...over,
})

const makeProvider = (id: string, label: string): Provider => ({
  id,
  family: id,
  label,
  status: 'ready',
  enabled: true,
  models: [],
  defaultMode: 'auto',
  modes: [],
})

const renderWorkerHooks = (props: { workerId: string; parentId: string; embedded?: boolean }) => {
  recordedHooks.length = 0
  const html = renderToStaticMarkup(createElement(WorkerView, props))
  return { html, hooks: [...recordedHooks] }
}

describe('WorkerView hook ordering regression', () => {
  afterEach(() => {
    useApp.setState({ agents: {}, timelines: {}, providers: [] })
  })

  it('calls the exact same React hooks in the exact same order across missing, archived, and active worker renders', () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude', title: 'Main conversation' })
    const activeWorker = makeAgent({
      id: 'w1',
      parentId: 'p1',
      provider: 'codex',
      title: 'Second opinion',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'shared-readonly',
        label: 'Independent check',
        routeReason: 'different_family · highest remaining quota (85%)',
      },
    })

    useApp.setState({
      providers: [makeProvider('claude', 'Claude'), makeProvider('codex', 'Codex')],
      agents: { p1: parent },
      timelines: {},
    })
    const missing = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: true })
    expect(missing.html).toContain('Worker no longer exists')

    useApp.setState({
      agents: { p1: parent, w1: { ...activeWorker, archived: true } },
    })
    const archived = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: true })
    expect(archived.html).toContain('Worker no longer exists')
    expect(archived.hooks).toEqual(missing.hooks)

    useApp.setState({
      agents: { p1: parent, w1: activeWorker },
      timelines: {
        w1: {
          items: [{ kind: 'assistant', text: 'Verified finding from Codex.' }],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
      },
    })
    const active = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: true })
    expect(active.html).toContain('#1')
    expect(active.html).toContain('Task · ')
    expect(active.html).toContain('Independent check')
    expect(active.html).toContain('Quote to main')
    expect(active.html).not.toContain('Forward')
    expect(active.html).not.toContain('Publish to board')
    expect(active.html).toContain('different_family')
    expect(active.hooks).toEqual(missing.hooks)
    expect(active.hooks.filter((h) => h === 'useMemo')).toHaveLength(3)

    useApp.setState({ agents: { p1: parent, w1: { ...activeWorker, status: 'running' } } })
    const running = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: true })
    expect(running.html).toContain('Stop')

    useApp.setState({ agents: { p1: parent, w1: { ...activeWorker, status: 'error' } } })
    const failed = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: true })
    expect(failed.html).toContain('worker-retry-btn')
    expect(failed.html).not.toContain('Retry with another model')
  })

  it('allows send-back for compare and non-handoff workers, excludes handoff, and shows fork/brief context tooltips regardless of role', () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude', title: 'Main conversation' })
    const base = makeAgent({
      id: 'w1',
      parentId: 'p1',
      provider: 'codex',
      title: 'Child run',
    })
    useApp.setState({
      providers: [makeProvider('claude', 'Claude'), makeProvider('codex', 'Codex')],
      timelines: {
        w1: {
          items: [{ kind: 'assistant', text: 'Summary output.' }],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
      },
    })

    useApp.setState({
      agents: {
        p1: parent,
        w1: {
          ...base,
          lineage: { parentAgentId: 'p1', role: 'compare', visibility: 'supervised', contextMode: 'brief' },
        },
      },
    })
    const compare = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: false })
    expect(compare.html).toContain('Quote to main')
    expect(compare.html).toContain('Carries parent conversation context summary')

    useApp.setState({
      agents: {
        p1: parent,
        w1: {
          ...base,
          lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', contextMode: 'fork' },
        },
      },
    })
    const reviewer = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: false })
    expect(reviewer.html).toContain('Send to fix')
    expect(reviewer.html).toContain('Forked from parent conversation')

    useApp.setState({
      agents: {
        p1: parent,
        w1: {
          ...base,
          lineage: { parentAgentId: 'p1', role: 'handoff', visibility: 'supervised' },
        },
      },
    })
    const handoff = renderWorkerHooks({ workerId: 'w1', parentId: 'p1', embedded: false })
    expect(handoff.html).not.toContain('Quote to main')
    expect(handoff.html).not.toContain('Send to fix')
  })
})
