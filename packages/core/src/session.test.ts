import { describe, expect, it } from 'vitest'
import { type Link, type Opened, ServiceClient } from './client'
import { createSession, MAX_CACHED_TIMELINES, type Timeline } from './session'

type Message = { type: string; requestId: string; agentIds?: unknown }

/** A link the test drives: the hello answered, each request answered `ok`, the timeline's when the test says. */
function fakeLink() {
  let listener: (frame: string | Uint8Array) => void = () => {}
  let end: () => void = () => {}
  const closed = new Promise<void>((resolve) => (end = resolve))
  const say = (message: unknown) =>
    void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
  const timelineAsks: Message[] = []
  const subscriptionUpdates: string[][] = []
  const link: Link = {
    send(frame) {
      const parsed = JSON.parse(frame as string) as { type: string; message?: Message }
      if (parsed.type === 'hello') say({ type: 'status', payload: { status: 'server_info', hostname: 'mac' } })
      else if (parsed.message?.type === 'fetch_agent_timeline_request') timelineAsks.push(parsed.message)
      else if (parsed.message?.type === 'agent.timeline.set_subscription.request') {
        const ids = Array.isArray(parsed.message.agentIds) ? (parsed.message.agentIds as string[]) : []
        subscriptionUpdates.push([...ids].sort())
        say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
      } else if (parsed.message?.requestId)
        say({ type: `${parsed.message.type}_response`, payload: { requestId: parsed.message.requestId, ok: true } })
    },
    onFrame: (l) => (listener = l),
    close: () => end(),
    closed,
  }
  return {
    link,
    timelineAsks,
    subscriptionUpdates,
    /** The service's answer to every timeline request so far. */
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
    /** The service's refusal of one timeline request. */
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

describe('a conversation opened', () => {
  it('with rows kept from before says it is refreshing until the latest ones come', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false }, { timelines: { a: kept } })
    session.start()
    await settle()
    expect(client.state.status).toBe('open')

    session.openAgent('a')
    await settle()
    expect(fake.timelineAsks).toHaveLength(1)
    // The kept rows stay as they are (no full-screen loading), marked as being brought up to date.
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: true })

    fake.answerTimelines()
    await settle()
    expect(session.store.getState().timelines.a).toMatchObject({ loading: false, refreshing: false })
    client.stop()
  })

  it('with nothing kept loads, and is not refreshing', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    session.openAgent('a')
    await settle()
    fake.failTimeline(0, 'fetch_agent_timeline_request timed out')
    await settle()
    // Nothing to show and the reason kept: what a screen needs to say so and offer another try.
    expect(session.store.getState().timelines.a).toMatchObject({
      items: [],
      loading: false,
      error: 'fetch_agent_timeline_request timed out',
    })

    // The conversation opened again with that (empty) timeline kept: a quiet refresh.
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    // Two opens for the same long conversation overlap. Answer the second
    // request first with the page that should remain visible, then answer the
    // older request with an empty/stale result.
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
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
    // What changed since is asked for first; a service that answers with its latest rows instead is asked for as many as are shown.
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()
    fake.subscriptionUpdates.length = 0

    // Parent chat screen mounts and watches `parent`.
    const unwatchParent1 = session.watchTimeline('parent')
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    // A second watch on `parent` increments the ref-count without redundant RPC.
    const unwatchParent2 = session.watchTimeline('parent')
    await settle()
    expect(fake.subscriptionUpdates).toHaveLength(1)

    // Worker screen mounts over parent chat.
    const unwatchWorker = session.watchTimeline('worker')
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent', 'worker'])

    // Worker unmounts: parent stays subscribed, worker is unsubscribed.
    unwatchWorker()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    // Calling the same release callback twice is idempotent and does not underflow.
    unwatchParent1()
    unwatchParent1()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['parent'])

    // Final watcher releases: subscription clears cleanly.
    unwatchParent2()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual([])
    client.stop()
  })

  it('keeps an overlapping peek and watch subscribed until both release', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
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
    // Still watched, so never unsubscribed yet.
    expect(fake.subscriptionUpdates.at(-1)).toEqual(['w1'])

    unwatch()
    await settle()
    expect(fake.subscriptionUpdates.at(-1)).toEqual([])
    client.stop()
  })

  it('evicts least-recently-used unwatched timelines past MAX_CACHED_TIMELINES while protecting watched ones', async () => {
    const fake = fakeLink()
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
    const session = createSession(client, { notify: () => {}, watching: () => false })
    session.start()
    await settle()

    // Watch `a0` so it must never be evicted while mounted.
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
    // Oldest unwatched entries (a1..a5) were evicted, newest entries kept.
    for (let i = 1; i <= 5; i++) expect(keys).not.toContain(`a${i}`)
    expect(keys).toContain(`a${MAX_CACHED_TIMELINES + 4}`)

    // Touch `a6` so it becomes most recently used, then load one more unwatched timeline: `a7` should evict instead.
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
    const client = new ServiceClient(async (): Promise<Opened> => ({
      link: fake.link,
      hello: { type: 'hello' },
      url: 'x',
    }))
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
    // All are actively watched so none evicted yet.
    expect(Object.keys(session.store.getState().timelines)).toHaveLength(MAX_CACHED_TIMELINES + 3)

    // Releasing watchers immediately evicts back down to MAX_CACHED_TIMELINES.
    for (const release of releases) release()
    expect(Object.keys(session.store.getState().timelines)).toHaveLength(MAX_CACHED_TIMELINES)
    expect(session.store.getState().timelines.w0).toBeUndefined()
    expect(session.store.getState().timelines[`w${MAX_CACHED_TIMELINES + 2}`]).toBeDefined()
    client.stop()
  })
})
