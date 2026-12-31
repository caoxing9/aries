import { describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { type Link, type Opened, ServiceClient } from './client'
import type { Agent, CollabBoard, Project, Provider, Workspace } from './model'
import { createConversationStore } from './conversationStore'
import {
  agentsOfWorkspace,
  createSession,
  emptySession,
  evictTimelines,
  MAX_CACHED_TIMELINES,
  type SessionState,
  type StreamScheduler,
  type Timeline,
} from './session'
import { conversationContext, withNotes, withQuotes } from './text'
import { itemOf, stableItemId } from './timeline'

type Message = { type: string; requestId: string; agentIds?: unknown; events?: unknown; [key: string]: unknown }

function fakeLink(
  options: { failRequestTypes?: Record<string, string>; agentsOnFetch?: unknown[]; holdSendMessage?: boolean } = {},
) {
  let listener: (frame: string | Uint8Array) => void = () => {}
  let end: () => void = () => {}
  const closed = new Promise<void>((resolve) => (end = resolve))
  const say = (message: unknown) =>
    void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
  const timelineAsks: Message[] = []
  const sendAsks: Message[] = []
  const subscriptionUpdates: string[][] = []
  const requests: Message[] = []
  const link: Link = {
    send(frame) {
      const parsed = JSON.parse(frame as string) as { type: string; message?: Message }
      if (parsed.type === 'hello') say({ type: 'status', payload: { status: 'server_info', hostname: 'mac' } })
      else if (parsed.message) {
        requests.push(parsed.message)
        const failErr = options.failRequestTypes?.[parsed.message.type]
        if (failErr && parsed.message.requestId) {
          say({ type: 'rpc_error', payload: { requestId: parsed.message.requestId, error: failErr } })
          return
        }
        if (parsed.message.type === 'fetch_agent_timeline_request') timelineAsks.push(parsed.message)
        else if (parsed.message.type === 'send_agent_message_request' && options.holdSendMessage)
          sendAsks.push(parsed.message)
        else if (parsed.message.type === 'agent.timeline.set_subscription.request') {
          const ids = Array.isArray(parsed.message.agentIds) ? (parsed.message.agentIds as string[]) : []
          subscriptionUpdates.push([...ids].sort())
          say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
        } else if (parsed.message.type === 'fetch_agents_request') {
          say({
            type: 'fetch_agents_response',
            payload: { requestId: parsed.message.requestId, entries: options.agentsOnFetch ?? [] },
          })
        } else if (parsed.message.requestId) {
          say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
        }
      }
    },
    onFrame: (l) => (listener = l),
    close: () => end(),
    closed,
  }
  return {
    link,
    timelineAsks,
    sendAsks,
    subscriptionUpdates,
    requests,
    answerSend(payload: Record<string, unknown> = {}, error?: string) {
      const ask = sendAsks.shift()
      if (!ask) throw new Error('No pending send')
      say({
        type: error ? 'rpc_error' : 'send_agent_message_response',
        payload: { requestId: ask.requestId, error, ...payload },
      })
    },
    answerTimelines() {
      for (const ask of timelineAsks.splice(0))
        say({ type: 'fetch_agent_timeline_response', payload: { requestId: ask.requestId, entries: [] } })
    },
    answerTimeline(index: number, payload: Record<string, unknown> = {}) {
      const ask = timelineAsks[index]
      if (!ask) throw new Error(`No timeline request at index ${index}`)
      timelineAsks.splice(index, 1)
      say({
        type: 'fetch_agent_timeline_response',
        payload: { requestId: ask.requestId, entries: [], ...payload },
      })
    },
    failTimeline(index: number, error: string) {
      const ask = timelineAsks[index]
      if (!ask) throw new Error(`No timeline request at index ${index}`)
      timelineAsks.splice(index, 1)
      say({ type: 'rpc_error', payload: { requestId: ask.requestId, error } })
    },
    emitEvent(type: string, payload: Record<string, unknown>) {
      say({ type, payload })
    },
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const kept: Timeline = { items: [], hasOlder: false, loading: false, loadingOlder: false }

const mkTimeline = (): Timeline => ({ items: [], hasOlder: false, loading: false, loadingOlder: false })

const mkAgent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  workspaceId: 'w1',
  title: id,
  provider: 'claude',
  cwd: '/repo',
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

const mkProject = (id: string): Project => ({
  id,
  name: id,
  rootPath: `/repo/${id}`,
  kind: 'git',
})

const mkWorkspace = (id: string): Workspace => ({
  id,
  projectId: 'p1',
  projectName: 'p1',
  projectRoot: '/repo/p1',
  name: id,
  directory: `/repo/p1/${id}`,
  kind: 'worktree',
  status: '',
  additions: 0,
  deletions: 0,
  activityAt: '2026-01-01T00:00:00Z',
  pinned: false,
  archiving: false,
  scripts: [],
})

const mkBoard = (id: string): CollabBoard => ({
  id,
  workspaceDir: '/repo',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  items: [],
})

const clientFor = (fake: ReturnType<typeof fakeLink>) =>
  new ServiceClient(async (): Promise<Opened> => ({ link: fake.link, hello: { type: 'hello' }, url: 'x' }))

describe('the first load after connecting', () => {
  it('on a link that went silent, reconnects and loads again without a load-failure notice', async () => {
    vi.useFakeTimers()
    try {
      const silent = fakeLink()
      const silentSend = silent.link.send.bind(silent.link)
      silent.link.send = (frame) => {
        const parsed = JSON.parse(frame as string) as { type: string }
        if (parsed.type === 'hello') setTimeout(() => silentSend(frame), 6000)
      }
      const healthy = fakeLink()
      const links = [silent, healthy]
      const client = new ServiceClient(
        async (): Promise<Opened> => ({ link: (links.shift() ?? healthy).link, hello: { type: 'hello' }, url: 'x' }),
        { pingMs: 10_000, deadMs: 25_000, graceMs: Infinity },
      )
      const notify = vi.fn()
      const session = createSession(client, { notify, watching: () => false })
      session.start()
      await vi.advanceTimersByTimeAsync(6000)
      expect(client.state.status).toBe('open')
      expect(session.store.getState().loaded).toBe(false)

      await vi.advanceTimersByTimeAsync(30_000)
      await vi.advanceTimersByTimeAsync(10)
      expect(client.state.status).toBe('open')
      expect(healthy.requests.map((r) => r.type)).toContain('project.list.request')
      expect(session.store.getState().loaded).toBe(true)
      expect(notify).not.toHaveBeenCalled()
      client.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still says so when the service refuses a load over a link that answers', async () => {
    const fake = fakeLink({ failRequestTypes: { 'project.list.request': 'boom' } })
    const client = clientFor(fake)
    const notify = vi.fn()
    const session = createSession(client, { notify, watching: () => false })
    session.start()
    await settle()
    expect(notify).toHaveBeenCalledWith('Could not load: boom', 'error')
    client.stop()
  })
})

describe('a conversation opened', () => {
  it('with rows kept from before says it is refreshing until the latest ones come', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false }, { timelines: { a: kept } })
    session.start()
    await settle()
    expect(client.state.status).toBe('open')

    session.openAgent('a')
    await settle()
    expect(fake.timelineAsks).toHaveLength(1)
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: true })

    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    client.stop()
  })

  it('with nothing kept loads, and is not refreshing', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    session.openAgent('a')
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: true })
    expect(session.store.getState().timelines.a?.refreshing).toBeFalsy()

    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    client.stop()
  })

  it('keeps the failure of a load that never came, and drops it once a later one gets through', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    session.openAgent('a')
    await settle()
    fake.failTimeline(0, 'fetch_agent_timeline_request timed out')
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({
      items: [],
      loading: false,
      error: 'fetch_agent_timeline_request timed out',
    })

    session.openAgent('a')
    await settle()
    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    expect(session.store.getState().timelines.a?.error).toBeUndefined()
    client.stop()
  })

  it('does not let an older refresh overwrite the newest page', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    const first = session.loadTimeline('a')
    await settle()
    const second = session.loadTimeline('a', { quiet: true })
    await settle()
    expect(fake.timelineAsks).toHaveLength(2)
    fake.answerTimeline(1, {
      epoch: 'a',
      entries: [{ seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'new page' } }],
    })
    await settle()
    expect(session.store.getState().timelines.a?.items).toEqual([{ kind: 'user', text: 'new page' }])
    fake.answerTimeline(0)
    await Promise.all([first, second])
    expect(session.store.getState().timelines.a?.items).toEqual([{ kind: 'user', text: 'new page' }])
    client.stop()
  })

  it('replays streamed rows after the page cursor without dropping the page history', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    const load = session.loadTimeline('a')
    await settle()
    fake.emitEvent('agent_stream', {
      agentId: 'a',
      epoch: 'a',
      seq: 2,
      event: { type: 'timeline', item: { type: 'assistant_message', text: 'live reply' } },
    })
    await settle()
    fake.answerTimeline(0, {
      epoch: 'a',
      entries: [{ seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'prompt' } }],
    })
    await load
    expect(session.store.getState().timelines.a?.items).toEqual([
      { kind: 'user', text: 'prompt' },
      { kind: 'assistant', text: 'live reply' },
    ])
    expect(session.store.getState().timelines.a?.endCursor).toEqual({ epoch: 'a', seq: 2 })
    client.stop()
  })

  it('keeps older pages already loaded when refreshing the tail', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          a: {
            items: [
              { kind: 'user', text: 'older', messageId: 'm1' },
              { kind: 'user', text: 'middle', messageId: 'm2' },
              { kind: 'user', text: 'latest', messageId: 'm3' },
            ],
            hasOlder: true,
            startCursor: { epoch: 'a', seq: 1 },
            endCursor: { epoch: 'a', seq: 3 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )
    session.start()
    await settle()

    const load = session.loadTimeline('a', { quiet: true })
    await settle()
    expect(fake.timelineAsks[0]).toMatchObject({ direction: 'after', cursor: { epoch: 'a', seq: 3 } })
    fake.answerTimeline(0, { epoch: 'a', reset: true, entries: [] })
    await settle()
    expect(fake.timelineAsks[0]).toMatchObject({ direction: 'tail', limit: 10 })
    fake.answerTimeline(0, {
      epoch: 'a',
      hasOlder: true,
      entries: [
        { seqStart: 2, seqEnd: 2, item: { type: 'user_message', text: 'middle', messageId: 'm2' } },
        { seqStart: 3, seqEnd: 3, item: { type: 'user_message', text: 'latest', messageId: 'm3' } },
      ],
    })
    await load
    const timeline = session.store.getState().timelines.a
    expect(timeline?.items.map((item) => item.kind === 'user' && item.text)).toEqual(['older', 'middle', 'latest'])
    expect(timeline?.startCursor).toEqual({ epoch: 'a', seq: 1 })
    client.stop()
  })
})

describe('timeline watch ref-counting and LRU eviction', () => {
  it('ref-counts stacked watchers, ignores duplicate releases, and unsubscribes on unmount', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()
    fake.subscriptionUpdates.length = 0

    const unwatchParent1 = session.watchTimeline('parent')
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    const unwatchParent2 = session.watchTimeline('parent')
    await settle()
    expect(fake.subscriptionUpdates).toHaveLength(1)

    const unwatchWorker = session.watchTimeline('worker')
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent', 'worker'])

    unwatchWorker()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    unwatchParent1()
    unwatchParent1()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    unwatchParent2()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual([])
    client.stop()
  })

  it('keeps an overlapping peek and watch subscribed until both release', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()
    fake.subscriptionUpdates.length = 0

    const unpeek = session.peekTimeline('w1')
    await settle()
    fake.answerTimelines()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['w1'])

    const unwatch = session.watchTimeline('w1')
    unpeek()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['w1'])

    unwatch()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual([])
    client.stop()
  })

  it('evicts least-recently-used unwatched timelines past MAX_CACHED_TIMELINES while protecting watched ones', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    const unwatch0 = session.watchTimeline('a0')
    for (let i = 0; i < MAX_CACHED_TIMELINES + 5; i++) {
      const p = session.loadTimeline(`a${i}`)
      await settle()
      fake.answerTimelines()
      await p
    }

    const keys = Object.keys(session.store.getState().timelines)
    expect(keys).toHaveLength(MAX_CACHED_TIMELINES)
    expect(keys).toContain('a0')
    for (let i = 1; i <= 5; i++) expect(keys).not.toContain(`a${i}`)
    expect(keys).toContain(`a${MAX_CACHED_TIMELINES + 4}`)

    const refresh6 = session.loadTimeline('a6', { quiet: true })
    await settle()
    fake.answerTimelines()
    await refresh6

    const loadExtra = session.loadTimeline('extra')
    await settle()
    fake.answerTimelines()
    await loadExtra

    const afterTouch = Object.keys(session.store.getState().timelines)
    expect(afterTouch).toHaveLength(MAX_CACHED_TIMELINES)
    expect(afterTouch).toContain('a0')
    expect(afterTouch).toContain('a6')
    expect(afterTouch).not.toContain('a7')
    expect(afterTouch).toContain('extra')

    unwatch0()
    client.stop()
  })

  it('evicts previously protected timelines when watchers release past the cache cap', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    const releases: (() => void)[] = []
    for (let i = 0; i < MAX_CACHED_TIMELINES + 3; i++) {
      releases.push(session.watchTimeline(`w${i}`))
      const p = session.loadTimeline(`w${i}`)
      await settle()
      fake.answerTimelines()
      await p
    }
    expect(Object.keys(session.store.getState().timelines)).toHaveLength(MAX_CACHED_TIMELINES + 3)

    for (const release of releases) release()
    expect(Object.keys(session.store.getState().timelines)).toHaveLength(MAX_CACHED_TIMELINES)
    expect(session.store.getState().timelines.w0).toBeUndefined()
    expect(session.store.getState().timelines[`w${MAX_CACHED_TIMELINES + 2}`]).toBeDefined()
    client.stop()
  })

  it('evictTimelines evicts oldest idle timelines beyond max while keeping protected and running timelines', () => {
    const timelines: Record<string, Timeline> = {}
    const agents: Record<string, Agent> = {}
    const order = new Set<string>()
    for (let i = 0; i < 35; i++) {
      const id = `a${i}`
      timelines[id] = mkTimeline()
      agents[id] = mkAgent(id, { status: i === 1 ? 'running' : 'idle' })
      order.add(id)
    }

    const result = evictTimelines(timelines, agents, order, new Set(['a0']), 30)
    expect(Object.keys(result)).toHaveLength(30)
    expect('a0' in result).toBe(true)
    expect('a1' in result).toBe(true)
    expect('a2' in result).toBe(false)
    expect('a6' in result).toBe(false)
    expect('a7' in result).toBe(true)
    expect('a34' in result).toBe(true)
  })

  it('honors custom maxCachedTimelines and protectRunningTimelines for running agents and pending streams', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        maxCachedTimelines: 3,
        protectRunningTimelines: true,
        initial: {
          agents: {
            r1: mkAgent('r1', { status: 'running' }),
            p1: mkAgent('p1'),
            i1: mkAgent('i1'),
            i2: mkAgent('i2'),
            i3: mkAgent('i3'),
          },
          timelines: {
            r1: mkTimeline(),
            p1: { ...mkTimeline(), endCursor: { epoch: 'e1', seq: 1 } },
            i1: mkTimeline(),
          },
        },
      },
    )

    session.bufferStreamItem('p1', { kind: 'assistant', text: 'pending' }, { epoch: 'e1', seq: 2 })
    session.seedFirstMessage('i2', { prompt: 'hello' })
    session.seedFirstMessage('i3', { prompt: 'world' })

    const keys = Object.keys(session.store.getState().timelines)
    expect(keys).toContain('r1')
    expect(keys).toContain('p1')
    expect(keys).not.toContain('i1')
    expect(keys).toContain('i3')
    session.stop()
  })
})

describe('stream coalescing, whitespace, stableItemId, and gap handling', () => {
  it('coalesces rapid streaming deltas in an unshared draft without mutating published snapshots', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(
      client,
      { notify: () => {}, watching: () => true },
      {
        timelines: {
          a: {
            items: [{ kind: 'user', text: 'hi', messageId: 'm1' }],
            hasOlder: false,
            startCursor: { epoch: 'e', seq: 1 },
            endCursor: { epoch: 'e', seq: 1 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )
    session.start()
    await settle()

    fake.emitEvent('agent_stream', {
      agentId: 'a',
      epoch: 'e',
      seq: 2,
      event: { type: 'timeline', item: { type: 'assistant_message', text: 'tok0' } },
    })
    await settle()
    const firstSnapshot = session.store.getState().timelines.a.items
    expect(firstSnapshot[1]).toMatchObject({ kind: 'assistant', text: 'tok0' })

    for (let i = 1; i <= 15; i++) {
      fake.emitEvent('agent_stream', {
        agentId: 'a',
        epoch: 'e',
        seq: 2 + i,
        event: { type: 'timeline', item: { type: 'assistant_message', text: `-${i}` } },
      })
    }
    await settle()
    expect(session.store.getState().timelines.a.items).toBe(firstSnapshot)
    expect(firstSnapshot[1]).toMatchObject({ kind: 'assistant', text: 'tok0' })

    session.flushStream()
    const flushed = session.store.getState().timelines.a
    expect(flushed.items).not.toBe(firstSnapshot)
    expect(firstSnapshot[1]).toMatchObject({ kind: 'assistant', text: 'tok0' })
    expect(flushed.items[1]).toMatchObject({
      kind: 'assistant',
      text: 'tok0-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15',
    })
    expect(flushed.endCursor).toEqual({ epoch: 'e', seq: 17 })
    client.stop()
  })

  it('coalesces buffered assistant and reasoning deltas into a single flush preserving cursor and whitespace rules', () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const agentId = 'stream-1'
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          [agentId]: {
            items: [{ kind: 'user', text: 'hello' }],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 1 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )

    let notifications = 0
    const unsub = session.store.subscribe(() => {
      notifications += 1
    })

    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: '   ' }, { epoch: 'e1', seq: 2 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: 'Hello' }, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: ' world' }, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: ' duplicate' }, { epoch: 'e1', seq: 4 })).toBe(
      false,
    )
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: '!' }, { epoch: 'e1', seq: 5 })).toBe(true)
    expect(notifications).toBe(0)

    session.flushStream(agentId)
    unsub()

    expect(notifications).toBe(1)
    const tl = session.store.getState().timelines[agentId]
    expect(tl.items).toEqual([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'Hello world!', at: undefined },
    ])
    expect(tl.endCursor).toEqual({ epoch: 'e1', seq: 5 })
    expect(tl.gap).toBeUndefined()
  })

  it('preserves stableItemId across multi-item batches for updated and newly started items', () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const agentId = 'stream-stable-id'
    const user = itemOf({ type: 'user_message', text: 'run', messageId: 'm1' })!
    const toolRunning = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'ls' },
    })!
    const existingAssistant = itemOf({ type: 'assistant_message', text: 'Working' })!
    const toolId = stableItemId(toolRunning)
    const assistantId = stableItemId(existingAssistant)
    expect(toolId).toBeDefined()
    expect(assistantId).toBeDefined()

    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          [agentId]: {
            items: [user, toolRunning, existingAssistant],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 3 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )

    const toolDone = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'completed',
      detail: { type: 'shell', command: 'ls' },
    })!
    const spaceDelta = itemOf({ type: 'assistant_message', text: ' ' })!
    const tailDelta = itemOf({ type: 'assistant_message', text: 'done' })!
    const firstReasoning = itemOf({ type: 'reasoning', text: 'step 1 ' })!
    const secondReasoning = itemOf({ type: 'reasoning', text: 'step 2' })!
    const reasoningId = stableItemId(firstReasoning)
    const freshAssistantFirst = itemOf({ type: 'assistant_message', text: 'Final' })!
    const freshAssistantSecond = itemOf({ type: 'assistant_message', text: ' answer' })!
    const freshAssistantId = stableItemId(freshAssistantFirst)

    expect(session.bufferStreamItem(agentId, toolDone, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(session.bufferStreamItem(agentId, spaceDelta, { epoch: 'e1', seq: 5 })).toBe(true)
    expect(session.bufferStreamItem(agentId, tailDelta, { epoch: 'e1', seq: 6 })).toBe(true)
    expect(session.bufferStreamItem(agentId, firstReasoning, { epoch: 'e1', seq: 7 })).toBe(true)
    expect(session.bufferStreamItem(agentId, secondReasoning, { epoch: 'e1', seq: 8 })).toBe(true)
    expect(session.bufferStreamItem(agentId, freshAssistantFirst, { epoch: 'e1', seq: 9 })).toBe(true)
    expect(session.bufferStreamItem(agentId, freshAssistantSecond, { epoch: 'e1', seq: 10 })).toBe(true)

    session.flushStream(agentId)

    const items = session.store.getState().timelines[agentId].items
    expect(items).toHaveLength(5)
    expect(items[1]).toMatchObject({ kind: 'tool', callId: 'c1', status: 'completed' })
    expect(stableItemId(items[1])).toBe(toolId)
    expect(items[2]).toMatchObject({ kind: 'assistant', text: 'Working done' })
    expect(stableItemId(items[2])).toBe(assistantId)
    expect(items[3]).toMatchObject({ kind: 'reasoning', text: 'step 1 step 2' })
    expect(stableItemId(items[3])).toBe(reasoningId)
    expect(items[4]).toMatchObject({ kind: 'assistant', text: 'Final answer' })
    expect(stableItemId(items[4])).toBe(freshAssistantId)
  })

  it('keeps whitespace-only assistant deltas after an in-place earlier tool update in the same batch', () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const agentId = 'stream-ws-after-tool'
    const toolRunning = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'echo' },
    })!
    const assistant = itemOf({ type: 'assistant_message', text: 'Hello' })!
    const assistantId = stableItemId(assistant)

    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          [agentId]: {
            items: [toolRunning, assistant],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 2 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )

    const toolDone = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'completed',
      detail: { type: 'shell', command: 'echo' },
    })!
    expect(session.bufferStreamItem(agentId, toolDone, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: ' ' }, { epoch: 'e1', seq: 4 })).toBe(true)
    session.flushStream(agentId)

    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: 'world' }, { epoch: 'e1', seq: 5 })).toBe(true)
    session.flushStream(agentId)

    const items = session.store.getState().timelines[agentId].items
    expect(items[1]).toMatchObject({ kind: 'assistant', text: 'Hello world' })
    expect(stableItemId(items[1])).toBe(assistantId)
  })

  it('drops leading whitespace assistant deltas after a newly appended non-assistant item while keeping the first content ID', () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const agentId = 'stream-ws-after-new-tool'
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          [agentId]: {
            items: [{ kind: 'user', text: 'go' }],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 1 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )
    const newTool = itemOf({
      type: 'tool_call',
      callId: 'c-new',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'pwd' },
    })!
    const firstText = itemOf({ type: 'assistant_message', text: 'Hi' })!
    const firstTextId = stableItemId(firstText)

    expect(session.bufferStreamItem(agentId, newTool, { epoch: 'e1', seq: 2 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: '   ' }, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(session.bufferStreamItem(agentId, firstText, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'assistant', text: '!' }, { epoch: 'e1', seq: 5 })).toBe(true)
    session.flushStream(agentId)

    const items = session.store.getState().timelines[agentId].items
    expect(items).toHaveLength(3)
    expect(items[2]).toMatchObject({ kind: 'assistant', text: 'Hi!' })
    expect(stableItemId(items[2])).toBe(firstTextId)
  })

  it('marks gap when buffered sequence numbers skip', () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const agentId = 'stream-gap'
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        timelines: {
          [agentId]: {
            items: [],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 1 },
            loading: false,
            loadingOlder: false,
          },
        },
      },
    )
    expect(session.bufferStreamItem(agentId, { kind: 'reasoning', text: 'think ' }, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(session.bufferStreamItem(agentId, { kind: 'reasoning', text: 'more' }, { epoch: 'e1', seq: 5 })).toBe(true)
    session.flushStream(agentId)
    const tl = session.store.getState().timelines[agentId]
    expect(tl.items).toEqual([{ kind: 'reasoning', text: 'think more' }])
    expect(tl.endCursor).toEqual({ epoch: 'e1', seq: 5 })
    expect(tl.gap).toBe(true)
  })
})

describe('Session lifecycle, auto-watching, resetState, and adapter composition', () => {
  it('cleans up agents, boards, timelines, pending streams, and invokes onAgentRemoved on removeAgent', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const removed: string[] = []
    const session = createSession(client, {
      notify: () => {},
      watching: () => false,
      onAgentRemoved: (id) => removed.push(id),
    })
    session.start()
    await settle()

    session.upsertAgent(mkAgent('a1'))
    session.upsertBoard(mkBoard('a1'))
    session.seedFirstMessage('a1', { prompt: 'hello' })
    session.bufferStreamItem('a1', { kind: 'assistant', text: 'pending' }, { epoch: 'e1', seq: 1 })

    session.removeAgent('a1')
    session.flushStream()

    expect(session.store.getState().agents.a1).toBeUndefined()
    expect(session.store.getState().boards.a1).toBeUndefined()
    expect(session.store.getState().timelines.a1).toBeUndefined()
    expect(removed).toEqual(['a1'])
    client.stop()
  })

  it('auto-watches running supervised workers, reloads without clearing attention, and evicts archived ones', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      { autoWatchSupervisedWorkers: true, extraSessionEvents: ['todo_update'] },
    )
    session.start()
    await settle()

    const eventSub = fake.requests.find((r) => r.type === 'session.events.set_subscription.request')
    expect(eventSub?.events).toContain('todo_update')
    expect(eventSub?.events).toContain('project.update')

    fake.subscriptionUpdates.length = 0
    fake.timelineAsks.length = 0

    const worker = mkAgent('w1', {
      parentId: 'p1',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
    })
    session.upsertAgent(worker)
    await settle()

    expect(fake.subscriptionUpdates.at(-1)).toEqual(['w1'])
    expect(fake.timelineAsks).toHaveLength(1)
    fake.answerTimelines()
    await settle()

    fake.requests.length = 0
    fake.emitEvent('agent_stream', { agentId: 'w1', event: { type: 'turn_completed' } })
    await settle()

    expect(fake.timelineAsks).toHaveLength(1)
    expect(fake.requests.some((r) => r.type === 'clear_agent_attention')).toBe(false)
    fake.answerTimelines()
    await settle()

    session.upsertAgent({ ...worker, status: 'idle', archived: true })
    await settle()

    expect(fake.subscriptionUpdates.at(-1)).toEqual([])
    expect(session.store.getState().timelines.w1).toBeUndefined()
    client.stop()
  })

  it('auto-watches running supervised workers loaded during initial sync and flushes on replacement', async () => {
    const fake = fakeLink({
      agentsOnFetch: [
        {
          agent: {
            id: 'w-init',
            workspaceId: 'w1',
            title: 'worker',
            provider: 'codex',
            cwd: '/repo',
            status: 'running',
            parentAgentId: 'p1',
            lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
          },
        },
      ],
    })
    const client = clientFor(fake)
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      { autoWatchSupervisedWorkers: true },
    )
    session.start()
    await settle()

    expect(fake.subscriptionUpdates.at(-1)).toEqual(['w-init'])
    expect(fake.timelineAsks).toHaveLength(1)
    fake.answerTimeline(0, {
      epoch: 'e1',
      entries: [{ seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'go' } }],
    })
    await settle()

    session.bufferStreamItem('w-init', { kind: 'assistant', text: 'partial' }, { epoch: 'e1', seq: 2 })
    fake.emitEvent('agent.timeline.replacement', { agentId: 'w-init' })
    await settle()
    expect(session.store.getState().timelines['w-init']?.items[1]).toMatchObject({ kind: 'assistant', text: 'partial' })
    expect(fake.timelineAsks).toHaveLength(1)
    fake.answerTimelines()
    client.stop()
  })

  it('refreshes a partial turn when a tool from an earlier page finishes over the live stream', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: (id) => id === 'a' })
    session.start()
    await settle()
    const load = session.loadTimeline('a')
    await settle()
    const page = {
      epoch: 'ep',
      hasOlder: true,
      leadingTurnKey: 'u:one',
      entries: [{ seqStart: 4, seqEnd: 4, item: { type: 'assistant_message', text: 'Checking' } }],
    }
    const prefix = { steps: 2, dockedSteps: 0, blocked: false, lastToolFailed: false }
    fake.answerTimeline(0, { ...page, leadingTurnPrefix: { ...prefix, blocked: true, runningCallIds: ['early'] } })
    await load
    fake.emitEvent('agent_stream', {
      agentId: 'a',
      epoch: 'ep',
      seq: 5,
      event: { type: 'timeline', item: { type: 'tool_call', callId: 'early', status: 'completed' } },
    })
    fake.emitEvent('agent_stream', {
      agentId: 'a',
      epoch: 'ep',
      seq: 6,
      event: { type: 'timeline', item: { type: 'assistant_message', text: 'Done' } },
    })
    fake.emitEvent('agent_stream', { agentId: 'a', event: { type: 'turn_completed' } })
    await settle()
    expect(fake.timelineAsks[0]).toMatchObject({
      direction: 'after',
      cursor: { epoch: 'ep', seq: 6 },
      leadingTurnCursor: { epoch: 'ep', seq: 4 },
    })
    fake.answerTimeline(0, {
      epoch: 'ep',
      reset: false,
      endCursor: { epoch: 'ep', seq: 6 },
      refreshedTurnPrefix: prefix,
      entries: [],
    })
    await settle()
    const current = session.store.getState().timelines.a
    expect(current.leadingTurnPrefix?.blocked).toBe(false)
    expect(current.items.map((item) => item.kind)).toEqual(['assistant', 'assistant'])
    expect(current.endCursor?.seq).toBe(6)
    client.stop()
  })

  it('reloads watched agent on turn_completed but clears attention only when hooks.watching is true', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    let focused = false
    const session = createSession(client, { notify: () => {}, watching: (id) => focused && id === 'a1' })
    session.start()
    await settle()

    const unwatch = session.watchTimeline('a1')
    await settle()
    fake.requests.length = 0
    fake.timelineAsks.length = 0

    fake.emitEvent('agent_stream', { agentId: 'a1', event: { type: 'turn_completed' } })
    await settle()
    expect(fake.timelineAsks).toHaveLength(1)
    expect(fake.requests.some((r) => r.type === 'clear_agent_attention')).toBe(false)
    fake.answerTimelines()
    await settle()

    focused = true
    fake.requests.length = 0
    fake.emitEvent('agent_stream', { agentId: 'a1', event: { type: 'turn_completed' } })
    await settle()
    expect(fake.timelineAsks).toHaveLength(1)
    expect(fake.requests.some((r) => r.type === 'clear_agent_attention')).toBe(true)
    fake.answerTimelines()
    unwatch()
    client.stop()
  })

  it('agentsOfWorkspace includes promoted workers while excluding supervised workers and archived agents', () => {
    const top = mkAgent('top', { createdAt: '2026-01-01T00:00:00Z' })
    const promoted = mkAgent('promoted', {
      parentId: 'top',
      createdAt: '2026-01-02T00:00:00Z',
      lineage: { parentAgentId: 'top', role: 'worker', visibility: 'promoted' },
    })
    const supervised = mkAgent('supervised', {
      parentId: 'top',
      createdAt: '2026-01-03T00:00:00Z',
      lineage: { parentAgentId: 'top', role: 'worker', visibility: 'supervised' },
    })
    const archived = mkAgent('archived', { archived: true, createdAt: '2026-01-04T00:00:00Z' })
    const result = agentsOfWorkspace({ top, promoted, supervised, archived }, 'w1')
    expect(result.map((a) => a.id)).toEqual(['top', 'promoted'])
  })

  it.each([false, true])('keeps the server copy in place after a lost receipt (image: %s)', async (image) => {
    const fake = fakeLink({ holdSendMessage: true })
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => true })
    session.start()
    await settle()
    session.upsertAgent(mkAgent('a1'))
    const rows = () => session.store.getState().timelines.a1.items
    const rejected = session.sendMessage('a1', 'stale', { messageId: 'rejected' })
    fake.answerSend({}, 'The role changed')
    expect(await rejected).toBe(false)
    expect(rows()).toEqual([])
    const sending = session.sendMessage('a1', 'review', { messageId: 'sent' })
    const user = { type: 'user_message', messageId: 'sent', text: 'review', ...(image ? { images: ['a.png'] } : {}) }
    const events = [
      user,
      ...Array.from({ length: 4 }, (_, i) => ({ type: 'notification', message: String(i) })),
      { type: 'assistant_message', text: 'done' },
    ]
    events.forEach((item, i) =>
      fake.emitEvent('agent_stream', {
        agentId: 'a1',
        epoch: 'e',
        seq: i + 1,
        event: { type: 'timeline', item },
      }),
    )
    await settle()
    fake.answerSend({}, 'lost receipt')
    expect(await sending).toBe(false)
    expect(rows()).toEqual(events.map(itemOf))
    const retry = session.sendMessage('a1', 'review', { messageId: 'sent' })
    fake.answerSend({ agent: { id: 'a1', status: 'idle' } })
    expect(await retry).toBe(true)
    expect(rows()).toEqual(events.map(itemOf))
    client.stop()
  })

  it('sendMessage restores an archived agent before sending and aborts if restore fails', async () => {
    const okFake = fakeLink()
    const okClient = clientFor(okFake)
    const okSession = createSession(okClient, { notify: () => {}, watching: () => false })
    okSession.start()
    await settle()
    okSession.upsertAgent(mkAgent('a1', { archived: true }))
    okFake.requests.length = 0

    const sent = await okSession.sendMessage('a1', 'hello again', { messageId: 'm1' })
    expect(sent).toBe(true)
    expect(okFake.requests.map((r) => r.type)).toEqual(['refresh_agent_request', 'send_agent_message_request'])
    expect(okFake.requests[0]).toMatchObject({ agentId: 'a1', restore: true })
    expect(okSession.store.getState().agents.a1.archived).toBe(false)
    okClient.stop()

    const failFake = fakeLink({ failRequestTypes: { refresh_agent_request: 'boom' } })
    const failClient = clientFor(failFake)
    const notices: string[] = []
    const failSession = createSession(failClient, { notify: (m) => notices.push(m), watching: () => false })
    failSession.start()
    await settle()
    failSession.upsertAgent(mkAgent('a1', { archived: true }))
    failFake.requests.length = 0

    const failedSend = await failSession.sendMessage('a1', 'will fail', { messageId: 'm2' })
    expect(failedSend).toBe(false)
    expect(failFake.requests.map((r) => r.type)).toEqual(['refresh_agent_request'])
    expect(failSession.store.getState().agents.a1.archived).toBe(true)
    expect(notices[0]).toContain('Could not restore the conversation')
    failClient.stop()
  })

  it('attaches deduplicated roleMentions from user body only on real send_agent_message_request payloads and queued flushes', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const providers: Provider[] = [
      {
        id: 'codex',
        label: 'Codex',
        status: 'ready',
        enabled: true,
        signedIn: true,
        models: [],
        modes: [],
        roles: [
          { id: 'r-rev', name: 'reviewer', provider: 'codex' },
          { id: 'r-fe', name: '前端开发', provider: 'codex' },
        ],
      },
    ]
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      { initial: { agents: { a1: mkAgent('a1') } } },
    )
    session.start()
    await settle()
    session.store.setState({ providers })
    fake.requests.length = 0

    const img = [{ mimeType: 'image/png', data: 'AA==' }]
    const file = [{ id: 'f1', fileName: 'diff.patch' }]

    await session.sendMessage('a1', '@reviewer 检查这个改动', {
      messageId: 'm-lead',
      images: img,
      attachments: file,
    })
    expect(fake.requests.at(-1)).toMatchObject({
      type: 'send_agent_message_request',
      agentId: 'a1',
      text: '@reviewer 检查这个改动',
      messageId: 'm-lead',
      images: img,
      attachments: file,
      roleMentions: [{ id: 'r-rev', name: 'reviewer' }],
    })

    await session.sendMessage('a1', '@codex @Reviewer @前端开发 @reviewer 核对下', { messageId: 'm-mixed' })
    expect(fake.requests.at(-1)).toMatchObject({
      type: 'send_agent_message_request',
      text: '@codex @Reviewer @前端开发 @reviewer 核对下',
      roleMentions: [
        { id: 'r-rev', name: 'reviewer' },
        { id: 'r-fe', name: '前端开发' },
      ],
    })

    await session.sendMessage(
      'a1',
      '请让 @reviewer 看下，再让 @Reviewer 复核，忽略 dev@reviewer.com、src/@reviewer/a.ts、@reviewer/config.ts 和 @missing',
      { messageId: 'm-inline' },
    )
    expect(fake.requests.at(-1)).toMatchObject({
      type: 'send_agent_message_request',
      roleMentions: [{ id: 'r-rev', name: 'reviewer' }],
    })

    const other = mkAgent('other', { title: '和 @reviewer 讨论' })
    const attachedConv = conversationContext(other, [{ kind: 'user', text: '@reviewer @前端开发 old turn' } as never])
    const wrappedNoUserRole = withNotes(
      [{ quote: 'Ask @reviewer', comment: 'Also @前端开发', draft: false }],
      withQuotes(
        [{ source: 'Codex', text: '@reviewer said ok' }],
        `参考 《和 @reviewer 讨论》 总结这段内容\n\n${attachedConv}`,
      ),
    )
    await session.sendMessage('a1', wrappedNoUserRole, { messageId: 'm-excluded' })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')

    const wrappedWithUserRole = withNotes(
      [{ quote: 'Ask @reviewer', comment: 'Note @reviewer', draft: false }],
      withQuotes(
        [{ source: 'Codex', text: '@reviewer said ok' }],
        `[@reviewer 1.png] 参考 《和 @reviewer 讨论》 请让 @前端开发 看下\n\n${attachedConv}`,
      ),
    )
    await session.sendMessage('a1', wrappedWithUserRole, { messageId: 'm-wrapped-inline' })
    expect(fake.requests.at(-1)).toMatchObject({
      type: 'send_agent_message_request',
      roleMentions: [{ id: 'r-fe', name: '前端开发' }],
    })

    await session.sendMessage('a1', '[@reviewer 1.png]', {
      messageId: 'm-pure-pic',
      images: [{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'AAAA' }],
    })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')

    await session.sendMessage('a1', '[@reviewer shot]', {
      messageId: 'm-pure-pic-no-ext',
      images: [{ name: '@reviewer shot', mimeType: 'image/png', data: 'AAAA' }],
    })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')

    await session.sendMessage('a1', '普通消息 @unknownRole @codex', { messageId: 'm-unknown' })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')

    const notes = [{ id: 'f2', fileName: '@reviewer notes' }]
    const screenshot = [{ name: '@reviewer shot', mimeType: 'image/png', data: 'AAAA' }]
    await session.sendMessage('a1', '[@reviewer notes]', { messageId: 'm-attachment', attachments: notes })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')
    await session.sendMessage('a1', '请看 [@reviewer notes] [@reviewer shot] 请 @前端开发 核对', {
      messageId: 'm-attachment-caption',
      attachments: notes,
      images: screenshot,
    })
    expect(fake.requests.at(-1)?.roleMentions).toEqual([{ id: 'r-fe', name: '前端开发' }])

    await session.sendMessage('a1', '', { messageId: 'm-empty' })
    expect(fake.requests.at(-1)).not.toHaveProperty('roleMentions')

    const conv = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'queue',
    })
    conv.bindSession(session)
    const busy = mkAgent('a1', { status: 'running' })
    session.upsertAgent(busy)
    fake.requests.length = 0

    expect(
      conv.sendOrQueue(busy, {
        text: '请让 @reviewer 看下附件',
        images: [],
        attachments: file,
      }),
    ).toBe('queued')
    expect(
      conv.sendOrQueue(busy, {
        text: '普通词 @lateRole 不应事后识别 [@reviewer notes]',
        images: [],
        attachments: notes,
      }),
    ).toBe('queued')
    expect(conv.store.getState().queues.a1.map((item) => item.roleMentions)).toEqual([
      [{ id: 'r-rev', name: 'reviewer' }],
      [],
    ])
    expect(fake.requests).toEqual([])

    session.store.setState({
      providers: [
        {
          ...providers[0],
          roles: [
            { id: 'r-rev-recreated', name: 'reviewer', provider: 'codex' },
            { id: 'r-fe', name: '前端开发', provider: 'codex' },
            { id: 'r-late', name: 'lateRole', provider: 'codex' },
          ],
        },
      ],
    })

    session.upsertAgent(mkAgent('a1', { status: 'idle' }))
    await settle()
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]).toMatchObject({
      type: 'send_agent_message_request',
      agentId: 'a1',
      text: '请让 @reviewer 看下附件',
      attachments: file,
      roleMentions: [{ id: 'r-rev', name: 'reviewer' }],
    })
    expect(fake.requests.some((r) => r.type === 'agent.worker.mention.request')).toBe(false)

    session.upsertAgent(mkAgent('a1', { status: 'idle' }))
    await settle()
    expect(fake.requests).toHaveLength(2)
    expect(fake.requests[1]).toMatchObject({
      type: 'send_agent_message_request',
      agentId: 'a1',
      text: '普通词 @lateRole 不应事后识别 [@reviewer notes]',
      attachments: notes,
    })
    expect(fake.requests[1]).not.toHaveProperty('roleMentions')

    conv.bindSession(null)
    client.stop()

    const failTypes: Record<string, string> = { send_agent_message_request: 'Role changed' }
    const failFake = fakeLink({ failRequestTypes: failTypes })
    const failClient = clientFor(failFake)
    const failSession = createSession(
      failClient,
      { notify: () => {}, watching: () => false },
      { initial: { agents: { a1: mkAgent('a1', { status: 'running' }) }, providers } },
    )
    failSession.start()
    await settle()
    failSession.store.setState({ providers })
    const failConv = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
    failConv.bindSession(failSession)

    failConv.sendOrQueue(mkAgent('a1', { status: 'running' }), {
      text: '请让 @reviewer 看下附件',
      images: [],
      attachments: file,
    })
    failConv.sendOrQueue(mkAgent('a1', { status: 'running' }), {
      text: '普通词 @lateRole 后续消息',
      images: [],
      attachments: [],
    })
    const [staleItem, plainItem] = failConv.store.getState().queues.a1
    failFake.requests.length = 0
    failSession.upsertAgent(mkAgent('a1', { status: 'idle' }))
    await settle()

    expect(failFake.requests).toHaveLength(1)
    expect(failFake.requests[0]).toMatchObject({
      type: 'send_agent_message_request',
      roleMentions: [{ id: 'r-rev', name: 'reviewer' }],
    })
    expect(failConv.store.getState().queues.a1).toEqual([{ ...staleItem, failed: true }, plainItem])

    delete failTypes.send_agent_message_request
    failConv.removeFromQueue('a1', staleItem.id)
    await settle()

    expect(failFake.requests).toHaveLength(2)
    expect(failFake.requests[1]).toMatchObject({
      type: 'send_agent_message_request',
      text: '普通词 @lateRole 后续消息',
    })
    expect(failFake.requests[1]).not.toHaveProperty('roleMentions')
    expect(failConv.store.getState().queues.a1).toEqual([])

    failConv.bindSession(null)
    failClient.stop()
  })

  it.each([
    { status: 'idle', waitingOnWorkers: 0, released: true },
    { status: 'running', waitingOnWorkers: 0, released: false },
    { status: 'idle', waitingOnWorkers: 1, released: false },
  ])(
    'uses the retry receipt when status is $status with $waitingOnWorkers waiting',
    async ({ status, waitingOnWorkers, released }) => {
      const fake = fakeLink({ holdSendMessage: true })
      const client = clientFor(fake)
      const session = createSession(client, { notify: () => {}, watching: () => false })
      session.start()
      await settle()
      session.upsertAgent(mkAgent('a1'))
      const conv = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
      conv.bindSession(session)
      const next = { id: 'next', text: 'follow up', images: [], attachments: [] }
      conv.store.setState({ queues: { a1: [{ ...next, id: 'original', text: 'review', failed: true }, next] } })
      const retry = conv.sendQueued('a1', 'original')
      expect(fake.sendAsks.map((r) => r.messageId)).toEqual(['original'])
      fake.answerSend({ agent: { id: 'a1', status, waitingOnWorkers } })
      expect(await retry).toBe(true)
      expect(fake.sendAsks.map((r) => r.messageId)).toEqual(released ? ['next'] : [])
      if (!released) {
        fake.emitEvent('agent_update', { kind: 'upsert', agent: { id: 'a1', status: 'idle' } })
        await settle()
        expect(fake.sendAsks.map((r) => r.messageId)).toEqual(['next'])
      }
      fake.answerSend({ agent: { id: 'a1', status: 'running' } })
      await settle()
      expect(conv.store.getState().queues.a1).toEqual([])
      conv.bindSession(null)
      client.stop()
    },
  )

  it('resetState cancels scheduled streams, drops in-flight tails, and replaces the session slice', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const cancelSpy = vi.fn()
    let pendingRun: (() => void) | null = null
    const scheduler: StreamScheduler = {
      schedule(flush) {
        pendingRun = flush
        return () => {
          pendingRun = null
          cancelSpy()
        }
      },
    }
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      { streamScheduler: scheduler, initial: { agents: { a1: mkAgent('a1') }, timelines: { a1: mkTimeline() } } },
    )
    session.start()
    await settle()

    const inflight = session.loadTimeline('a1')
    await settle()
    session.bufferStreamItem('a1', { kind: 'assistant', text: 'buffered' }, { epoch: 'e1', seq: 1 })
    session.scheduleStreamFlush()
    expect(pendingRun).not.toBeNull()

    const nextAgent = mkAgent('b1')
    session.resetState({ agents: { b1: nextAgent } })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(session.store.getState().agents).toEqual({ b1: nextAgent })
    expect(session.store.getState().timelines).toEqual({})

    fake.answerTimelines()
    await inflight
    expect(session.store.getState().timelines.a1).toBeUndefined()
    client.stop()
  })

  it('composes cleanly into an external SessionStoreAdapter while preserving extra UI fields and firing hooks', async () => {
    interface AppState extends SessionState {
      view: string
      drafts: Record<string, string>
    }
    const external = createStore<AppState>(() => ({
      ...emptySession(),
      view: 'workspace:w1',
      drafts: { a1: 'unsent' },
    }))
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(
      client,
      {
        notify: () => {},
        watching: () => false,
        onAgentRemoved: (id) =>
          external.setState((s) => {
            const { [id]: _gone, ...drafts } = s.drafts
            return { drafts }
          }),
        onWorkspaceRemoved: (id) => external.setState((s) => (s.view === `workspace:${id}` ? { view: 'home' } : s)),
      },
      { store: external },
    )
    session.start()
    await settle()

    session.upsertProject(mkProject('p1'))
    expect(external.getState().projects.p1?.name).toBe('p1')
    expect(external.getState().view).toBe('workspace:w1')

    session.removeProject('p1')
    expect(external.getState().projects.p1).toBeUndefined()

    session.upsertWorkspace(mkWorkspace('w1'))
    session.upsertAgent(mkAgent('a1'))
    fake.emitEvent('agent_update', { kind: 'remove', agentId: 'a1' })
    fake.emitEvent('workspace_update', { kind: 'remove', id: 'w1' })
    await settle()

    expect(external.getState().agents.a1).toBeUndefined()
    expect(external.getState().drafts.a1).toBeUndefined()
    expect(external.getState().workspaces.w1).toBeUndefined()
    expect(external.getState().view).toBe('home')

    session.resetState({ projects: { p2: mkProject('p2') } })
    expect(external.getState().projects.p2?.id).toBe('p2')
    expect(external.getState().view).toBe('home')
    client.stop()
  })

  it('switches createWatchSlot atomically with one subscription RPC and no eviction of the target timeline', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const disposeSpy = vi.fn()
    const session = createSession(
      client,
      { notify: () => {}, watching: () => false },
      {
        maxCachedTimelines: 2,
        streamScheduler: {
          schedule: (flush) => {
            flush()
            return () => {}
          },
          dispose: disposeSpy,
        },
        initial: {
          agents: { a1: mkAgent('a1'), a2: mkAgent('a2'), a3: mkAgent('a3') },
          timelines: { a1: mkTimeline(), a2: mkTimeline(), a3: mkTimeline() },
        },
      },
    )
    session.start()
    await settle()

    const slot = session.createWatchSlot()
    slot('a2')
    await settle()
    const beforeSwitch = fake.subscriptionUpdates.length

    slot('a1')
    await settle()
    expect(fake.subscriptionUpdates).toHaveLength(beforeSwitch + 1)
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['a1'])
    expect(session.store.getState().timelines.a1).toBeDefined()
    expect(session.store.getState().timelines.a2).toBeDefined()
    expect(session.store.getState().timelines.a3).toBeUndefined()

    session.stop()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it('handles agent.turn_subagents.update with revision/epoch guards, withOlder turn merge, and cutTimeline clearing', async () => {
    const fake = fakeLink()
    const client = clientFor(fake)
    const session = createSession(client, { notify: () => {}, watching: () => true })
    session.start()
    await settle()

    const sub = fake.requests.find((r) => r.type === 'session.events.set_subscription.request')
    expect(sub?.events).toContain('agent.turn_subagents.update')

    const makeSnapshot = (
      parentAgentId: string,
      epoch: string,
      revision: number,
      phase: string,
      turns: Record<string, unknown>,
    ) => ({
      parentAgentId,
      epoch,
      revision,
      live: {
        phase,
        crownMode: phase === 'active' ? 'single' : 'settled',
        suppressLastTurnSettled: phase === 'active',
        waitingOnWorkers: false,
        waveKey: `${parentAgentId}:wave:${revision}`,
        active: [],
        completedKeys: [],
        runningCount: phase === 'active' ? 1 : 0,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: phase === 'active' ? 1 : 0,
        completedCount: 1,
      },
      turns,
    })
    const makeGroup = (turnKey: string, startSeq: number, endSeq: number, id: string) => ({
      turnKey,
      startSeq,
      endSeq,
      hasRunningTool: false,
      entries: [
        {
          key: `w:${id}`,
          kind: 'worker',
          childId: id,
          seq: 1,
          status: 'completed',
          origin: 'worker',
          title: id,
          provider: 'codex',
          clickable: true,
          firstSeenOrder: 0,
        },
      ],
    })

    fake.emitEvent('agent.turn_subagents.update', makeSnapshot('unopened', 'e1', 1, 'active', {}))
    await settle()
    expect(session.store.getState().timelines.unopened).toBeUndefined()

    const load = session.loadTimeline('p1', { quiet: true })
    await settle()
    fake.emitEvent(
      'agent.turn_subagents.update',
      makeSnapshot('p1', 'e1', 5, 'active', { 'u:m2': makeGroup('u:m2', 10, 15, 'w2') }),
    )
    await settle()
    fake.answerTimeline(0, {
      epoch: 'e1',
      hasOlder: true,
      leadingTurnKey: 'u:m2',
      leadingTurnPrefix: { steps: 1, dockedSteps: 0, blocked: true, lastToolFailed: false },
      turnSubagents: makeSnapshot('p1', 'e1', 4, 'settled', { 'u:m2': makeGroup('u:m2', 10, 15, 'w-stale') }),
      entries: [{ seqStart: 12, seqEnd: 12, item: { type: 'assistant_message', text: 'tail' } }],
    })
    await load

    const afterLoad = session.store.getState().timelines.p1
    expect(afterLoad.leadingTurnKey).toBe('u:m2')
    expect(afterLoad.leadingTurnPrefix?.blocked).toBe(true)
    expect(afterLoad.turnSubagents?.revision).toBe(5)
    expect(afterLoad.turnSubagents?.live.phase).toBe('active')
    expect(afterLoad.turnSubagents?.turns['u:m2']?.entries[0]?.childId).toBe('w2')

    const refBeforeStale = afterLoad.turnSubagents
    fake.emitEvent('agent.turn_subagents.update', makeSnapshot('p1', 'e1', 3, 'hidden', {}))
    await settle()
    expect(session.store.getState().timelines.p1.turnSubagents).toBe(refBeforeStale)

    const olderLoad = session.loadOlder('p1')
    await settle()
    fake.answerTimeline(0, {
      epoch: 'e1',
      hasOlder: false,
      turnSubagents: makeSnapshot('p1', 'e1', 4, 'hidden', { 'u:m1': makeGroup('u:m1', 1, 9, 'w1') }),
      entries: [
        { seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'first', messageId: 'm1' } },
        { seqStart: 10, seqEnd: 10, item: { type: 'user_message', text: 'second', messageId: 'm2' } },
      ],
    })
    await olderLoad

    const afterOlder = session.store.getState().timelines.p1
    expect(afterOlder.leadingTurnKey).toBeUndefined()
    expect(afterOlder.leadingTurnPrefix).toBeUndefined()
    expect(afterOlder.turnSubagents?.revision).toBe(5)
    expect(afterOlder.turnSubagents?.live.phase).toBe('active')
    expect(Object.keys(afterOlder.turnSubagents?.turns ?? {}).sort()).toEqual(['u:m1', 'u:m2'])

    fake.emitEvent('agent.turn_subagents.update', makeSnapshot('p1', 'e2', 1, 'hidden', {}))
    await settle()
    expect(session.store.getState().timelines.p1.turnSubagents?.epoch).toBe('e2')
    expect(session.store.getState().timelines.p1.turnSubagents?.revision).toBe(1)

    session.cutTimeline('p1', 'm2')
    expect(session.store.getState().timelines.p1.turnSubagents).toBeUndefined()
    expect(session.store.getState().timelines.p1.leadingTurnKey).toBeUndefined()
    client.stop()
  })
})
