import { describe, expect, it } from 'vitest'
import {
  activeTodos,
  applyLive,
  applyLiveBatch,
  type Cursor,
  cutBefore,
  isTodoComplete,
  itemOf,
  type Item,
  joinLive,
  joinLiveInPlace,
  mergeTimelineTail,
  olderAsk,
  pageOf,
  refreshTail,
  settled,
  type TimelineTailEvent,
  type TimelineTailState,
  visibleInlineTodos,
  withOlder,
} from './timeline'

type Json = Record<string, unknown>

const live = (rows: unknown[]): Item[] =>
  rows.reduce<Item[]>((items, row) => {
    const item = itemOf(row)
    return item ? applyLive(items, item) : items
  }, [])

describe('itemOf', () => {
  it("reads a message's picture names", () => {
    expect(itemOf({ type: 'user_message', text: 'look', messageId: 'm1', images: ['a.png', 3, 'b.jpg'] })).toEqual({
      kind: 'user',
      text: 'look',
      messageId: 'm1',
      at: undefined,
      images: ['a.png', 'b.jpg'],
    })
    expect(itemOf({ type: 'user_message', text: 'hi' })).not.toHaveProperty('images')
  })

  it('reads a tool call with its summary and error', () => {
    const item = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'failed',
      detail: { type: 'shell', command: 'ls -la', output: 'x' },
      error: { message: 'exit 1' },
    })
    expect(item).toMatchObject({ kind: 'tool', detailType: 'shell', summary: 'ls -la', error: 'exit 1' })
  })

  it('reads a retry notice', () => {
    expect(itemOf({ type: 'notification', message: 'API retry 3/10 · 529 overloaded_error · 12000 ms' })).toEqual({
      kind: 'retry',
      attempt: 3,
      max: 10,
      status: 529,
      error: 'overloaded_error',
      delayMs: 12000,
    })
    expect(itemOf({ type: 'notification', message: 'API retry 1/10 · - · 500 ms' })).toMatchObject({
      kind: 'retry',
      status: undefined,
    })
  })

  it('marks the in-progress todo line', () => {
    const item = itemOf({
      type: 'todo',
      tasks: true,
      items: [
        { text: 'Write tests', status: 'completed' },
        { text: 'Run tests', status: 'in_progress', activeForm: 'Running tests' },
      ],
    })
    expect(item).toEqual({
      kind: 'todo',
      live: true,
      lines: [
        { done: true, text: 'Write tests', doing: undefined },
        { done: false, text: 'Run tests', doing: 'Running tests' },
      ],
    })
  })

  it('skips kinds it does not know', () => {
    expect(itemOf({ type: 'something_new' })).toBeNull()
  })

  it('reads handoff segment dividers and orchestration user message sources', () => {
    expect(
      itemOf({
        type: 'handoff',
        fromProvider: 'claude',
        fromModel: 'claude-opus-4-6',
        toProvider: 'codex',
        toModel: 'gpt-5.4',
        summary: '## Goal\nShip it',
        at: '2026-12-03T00:00:00Z',
      }),
    ).toEqual({
      kind: 'handoff',
      fromProvider: 'claude',
      fromModel: 'claude-opus-4-6',
      toProvider: 'codex',
      toModel: 'gpt-5.4',
      summary: '## Goal\nShip it',
      at: '2026-12-03T00:00:00Z',
    })
    expect(
      itemOf({
        type: 'handoff',
        fromProvider: 'claude',
        fromModel: 'claude-opus-4-6',
        fromAgentHost: { id: 'host_mini', name: 'Mini 01' },
        toProvider: 'codex',
        toModel: 'gpt-5.4',
        toAgentHost: { id: 'host_studio', name: 'studio' },
        summary: '## Goal\nShip it',
        at: '2026-12-03T00:00:00Z',
      }),
    ).toEqual({
      kind: 'handoff',
      fromProvider: 'claude',
      fromModel: 'claude-opus-4-6',
      fromAgentHost: 'Mini 01',
      toProvider: 'codex',
      toModel: 'gpt-5.4',
      toAgentHost: 'studio',
      summary: '## Goal\nShip it',
      at: '2026-12-03T00:00:00Z',
    })
    expect(itemOf({ type: 'user_message', text: 'Worker result', source: 'orchestration' })).toMatchObject({
      kind: 'user',
      text: 'Worker result',
      source: 'orchestration',
    })
  })
})

describe('applyLive', () => {
  it('appends text deltas to the row being written and keeps the latest timestamp', () => {
    const items = live([
      { type: 'user_message', text: 'hi', messageId: 'm1', at: '2026-12-02T02:00:00Z' },
      { type: 'assistant_message', text: 'Hel', at: '2026-12-02T02:00:02Z' },
      { type: 'assistant_message', text: 'lo', at: '2026-12-02T02:00:15Z' },
      { type: 'reasoning', text: 'a' },
      { type: 'reasoning', text: 'b' },
    ])
    expect(items).toEqual([
      { kind: 'user', text: 'hi', messageId: 'm1', at: '2026-12-02T02:00:00Z' },
      { kind: 'assistant', text: 'Hello', at: '2026-12-02T02:00:15Z' },
      { kind: 'reasoning', text: 'ab' },
    ])
  })

  it('does not start an assistant row with whitespace alone', () => {
    expect(live([{ type: 'assistant_message', text: '\n' }])).toEqual([])
  })

  it('replaces a tool call by its id', () => {
    const items = live([
      { type: 'tool_call', callId: 'c1', status: 'running', detail: { type: 'read', filePath: '/a' } },
      { type: 'assistant_message', text: 'meanwhile' },
      { type: 'tool_call', callId: 'c1', status: 'completed', detail: { type: 'read', filePath: '/a' } },
    ])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ kind: 'tool', status: 'completed' })
  })

  it('does not repeat an echoed user message', () => {
    const items = live([
      { type: 'user_message', text: 'hi', messageId: 'm1' },
      { type: 'user_message', text: 'hi', messageId: 'm1' },
    ])
    expect(items).toHaveLength(1)
  })

  it('keeps one live task list and one compaction row', () => {
    const items = live([
      { type: 'todo', tasks: true, items: [{ text: 'a' }] },
      { type: 'compaction', status: 'loading' },
      { type: 'compaction', status: 'loading' },
      { type: 'todo', tasks: true, items: [{ text: 'a', status: 'completed' }] },
      { type: 'compaction', status: 'completed' },
    ])
    expect(items).toEqual([
      { kind: 'todo', live: true, lines: [{ done: true, text: 'a', doing: undefined }] },
      { kind: 'compaction', status: 'completed' },
    ])
  })

  it('updates each compaction in place through late usage and duplicate events', () => {
    const first = { type: 'compaction', compactionId: 'first', trigger: 'auto', beforeTokens: 172000 }
    const second = { type: 'compaction', compactionId: 'second', trigger: 'manual' }
    const events = [
      { ...first, status: 'loading' },
      { type: 'assistant_message', text: 'Progress' },
      { ...second, status: 'loading' },
      { ...first, status: 'completed' },
      { ...second, status: 'failed', error: 'Timeout' },
      { ...first, status: 'completed', afterTokens: 46000, windowTokens: 200000 },
      { ...second, status: 'loading' },
    ]
    const items = live(events)
    expect(items).toEqual([
      {
        kind: 'compaction',
        id: 'first',
        trigger: 'auto',
        status: 'completed',
        beforeTokens: 172000,
        afterTokens: 46000,
        windowTokens: 200000,
      },
      { kind: 'assistant', text: 'Progress' },
      { kind: 'compaction', id: 'second', trigger: 'manual', status: 'failed', error: 'Timeout' },
    ])
    expect(settled(events.map((event) => itemOf(event)!))).toEqual(items)
  })

  it('keeps older unkeyed compactions local to their turn and never treats an unknown result as success', () => {
    const events = [
      { type: 'compaction', status: 'loading' },
      { type: 'user_message', text: 'Continue' },
      { type: 'compaction', status: 'loading' },
      { type: 'compaction', status: 'canceled' },
      { type: 'compaction', status: 'unknown', beforeTokens: -1, afterTokens: Infinity, windowTokens: 0 },
    ]
    expect(live(events)).toEqual([
      { kind: 'compaction', status: 'loading' },
      { kind: 'user', text: 'Continue' },
      { kind: 'compaction', status: 'canceled' },
      { kind: 'compaction', status: 'unconfirmed' },
    ])
  })

  it('updates a turn’s todo list in place without overwriting an earlier turn’s', () => {
    const items = live([
      { type: 'user_message', text: 'first' },
      { type: 'todo', tasks: true, items: [{ text: 'a', status: 'in_progress' }] },
      { type: 'assistant_message', text: 'working' },
      { type: 'todo', tasks: true, items: [{ text: 'a', status: 'completed' }] },
      { type: 'user_message', text: 'second' },
      { type: 'todo', items: [{ text: 'b', completed: false }] },
      { type: 'todo', items: [{ text: 'b', completed: true }] },
    ])
    expect(items).toEqual([
      { kind: 'user', text: 'first', messageId: undefined, at: undefined },
      { kind: 'todo', live: true, lines: [{ done: true, text: 'a', doing: undefined }] },
      { kind: 'assistant', text: 'working', at: undefined },
      { kind: 'user', text: 'second', messageId: undefined, at: undefined },
      { kind: 'todo', live: false, lines: [{ done: true, text: 'b', doing: undefined }] },
    ])
  })

  it('keeps the last of a run of retries', () => {
    const items = live([
      { type: 'notification', message: 'API retry 1/10 · 529 overloaded_error · 1000 ms' },
      { type: 'notification', message: 'API retry 2/10 · 529 overloaded_error · 2000 ms' },
    ])
    expect(items).toEqual([expect.objectContaining({ kind: 'retry', attempt: 2 })])
  })
})

describe('settled', () => {
  it('folds compactions and repeated todos per turn but keeps other rows as they are', () => {
    const rows: Item[] = [
      { kind: 'user', text: 'first' },
      { kind: 'todo', live: false, lines: [{ done: false, text: 'step 1' }] },
      { kind: 'todo', live: false, lines: [{ done: false, text: 'step 1' }] },
      { kind: 'assistant', text: 'a' },
      { kind: 'todo', live: false, lines: [{ done: true, text: 'step 1' }] },
      { kind: 'user', text: 'second' },
      { kind: 'todo', live: false, lines: [{ done: false, text: 'step 2' }] },
      { kind: 'assistant', text: 'b' },
      { kind: 'compaction', status: 'loading' },
      { kind: 'compaction', status: 'loading' },
    ]
    expect(settled(rows)).toEqual([
      rows[0],
      rows[4],
      rows[3],
      rows[5],
      rows[6],
      rows[7],
      { kind: 'compaction', status: 'loading' },
    ])
  })
})

describe('pageOf', () => {
  it('reads entries and cursors', () => {
    const page = pageOf({
      epoch: 'e1',
      hasOlder: true,
      entries: [
        { item: { type: 'user_message', text: 'q' }, seqStart: 4, seqEnd: 4 },
        { item: { type: 'assistant_message', text: 'a' }, seqStart: 5, seqEnd: 9 },
      ],
    })
    expect(page.items).toHaveLength(2)
    expect(page.startCursor).toEqual({ epoch: 'e1', seq: 4 })
    expect(page.endCursor).toEqual({ epoch: 'e1', seq: 9 })
    expect(page.hasOlder).toBe(true)
  })

  it('prefers service cursors when a page carries them', () => {
    const page = pageOf({
      epoch: 'e1',
      hasOlder: true,
      startCursor: { epoch: 'e1', seq: 2 },
      endCursor: { epoch: 'e1', seq: 20 },
      entries: [{ item: { type: 'assistant_message', text: 'tail' }, seqStart: 2, seqEnd: 3 }],
    })
    expect(page.startCursor).toEqual({ epoch: 'e1', seq: 2 })
    expect(page.endCursor).toEqual({ epoch: 'e1', seq: 20 })
  })
})

describe('mergeTimelineTail', () => {
  const keep = (_shown: Item[], record: Item[]) => record
  const user = (text: string, messageId: string): Item => ({ kind: 'user', text, messageId })
  const assistant = (text: string): Item => ({ kind: 'assistant', text })

  it('stitches a tail that starts in the middle of a turn without duplicating its prefix', () => {
    const current = {
      items: [user('old', 'm1'), assistant('work'), user('next', 'm2'), assistant('done')],
      hasOlder: true,
      startCursor: { epoch: 'e', seq: 1 },
      endCursor: { epoch: 'e', seq: 4 },
    }
    const page = pageOf({
      epoch: 'e',
      hasOlder: true,
      startCursor: { epoch: 'e', seq: 2 },
      endCursor: { epoch: 'e', seq: 4 },
      entries: [
        { item: { type: 'assistant_message', text: 'work' }, seqStart: 2, seqEnd: 2 },
        { item: { type: 'user_message', text: 'next', messageId: 'm2' }, seqStart: 3, seqEnd: 3 },
        { item: { type: 'assistant_message', text: 'done' }, seqStart: 4, seqEnd: 4 },
      ],
    })
    const merged = mergeTimelineTail(current, page, [], keep)
    expect(merged.items).toEqual(current.items)
    expect(merged.startCursor).toEqual(current.startCursor)
  })

  it('keeps a fully loaded history when a tail page has no user message', () => {
    const current = {
      items: [user('old', 'm1'), assistant('work'), assistant('done')],
      hasOlder: false,
      startCursor: { epoch: 'e', seq: 1 },
      endCursor: { epoch: 'e', seq: 3 },
    }
    const page = pageOf({
      epoch: 'e',
      hasOlder: true,
      entries: [
        { item: { type: 'assistant_message', text: 'work' }, seqStart: 2, seqEnd: 2 },
        { item: { type: 'assistant_message', text: 'done' }, seqStart: 3, seqEnd: 3 },
      ],
    })
    const merged = mergeTimelineTail(current, page, [], keep)
    expect(merged.items).toEqual(current.items)
    expect(merged.hasOlder).toBe(false)
  })

  it('does not use duplicate user text as an anchor when message ids differ', () => {
    const current = {
      items: [user('ok', 'old'), user('later', 'later'), assistant('reply')],
      hasOlder: true,
      startCursor: { epoch: 'e', seq: 1 },
      endCursor: { epoch: 'e', seq: 3 },
    }
    const page = pageOf({
      epoch: 'e',
      hasOlder: true,
      entries: [
        { item: { type: 'user_message', text: 'ok', messageId: 'new' }, seqStart: 2, seqEnd: 2 },
        { item: { type: 'assistant_message', text: 'reply' }, seqStart: 3, seqEnd: 3 },
      ],
    })
    const merged = mergeTimelineTail(current, page, [], keep)
    expect(merged.items).toEqual(current.items)
  })
})

describe('joinLive', () => {
  const say = (seq: number | undefined, text: string, epoch = 'a') => ({
    agentId: 'x',
    ...(seq === undefined ? {} : { seq, epoch }),
    event: { type: 'timeline', item: { type: 'assistant_message', text } },
  })
  type Shown = { items: Item[]; endCursor?: Cursor }
  const stream = (rows: Shown, events: Json[]) =>
    events.reduce<Shown>((shown, event) => {
      const item = itemOf((event.event as Json).item)
      return (item && joinLive(shown, item, event)) || shown
    }, rows)
  const page = pageOf({
    epoch: 'a',
    entries: [
      { item: { type: 'user_message', text: 'q' }, seqStart: 1, seqEnd: 1 },
      { item: { type: 'assistant_message', text: 'Hello world' }, seqStart: 2, seqEnd: 4 },
    ],
  })

  it('leaves out the deltas a page loaded mid-turn already has', () => {
    const shown = stream(page, [say(3, ' wor'), say(4, 'ld'), say(5, '!')])
    expect(shown.items[1]).toMatchObject({ kind: 'assistant', text: 'Hello world!' })
    expect(shown.endCursor).toEqual({ epoch: 'a', seq: 5 })
  })

  it('joins what comes from another epoch, or without a place in the stream', () => {
    expect(stream(page, [say(3, ' again', 'a.1')]).items[1]).toMatchObject({ text: 'Hello world again' })
    const placeless = stream(page, [say(undefined, '!')])
    expect(placeless.items[1]).toMatchObject({ text: 'Hello world!' })
    expect(placeless.endCursor).toEqual({ epoch: 'a', seq: 4 })
  })
})

describe('cutBefore', () => {
  const rows: Item[] = [
    { kind: 'user', text: 'first', messageId: 'm1' },
    { kind: 'assistant', text: 'done' },
    { kind: 'user', text: 'close it', messageId: 'm2' },
    { kind: 'assistant', text: 'closing' },
  ]

  it('leaves what came before the message', () => {
    expect(cutBefore(rows, 'm2')).toEqual(rows.slice(0, 2))
    expect(cutBefore(rows, 'm1')).toEqual([])
  })

  it('leaves the rows as they are when the message is not among them', () => {
    expect(cutBefore(rows, 'gone')).toBe(rows)
  })
})

describe('structured retry items', () => {
  it('reads structured retry items and folds consecutive retries in settled()', () => {
    const first = itemOf({
      type: 'retry',
      attempt: 1,
      max: 3,
      error: 'There was a network issue',
      delayMs: 3000,
      source: 'aries',
    })
    const offline = itemOf({
      type: 'retry',
      attempt: 1,
      max: 3,
      error: 'There was a network issue',
      delayMs: 4000,
      source: 'aries',
      waitingForNetwork: true,
    })
    expect(first).toEqual({
      kind: 'retry',
      attempt: 1,
      max: 3,
      status: undefined,
      error: 'There was a network issue',
      delayMs: 3000,
      source: 'aries',
    })
    expect(offline).toMatchObject({ kind: 'retry', source: 'aries', waitingForNetwork: true })
    expect(settled([first!, offline!])).toEqual([offline])
  })
})

describe('session-scoped todo projection', () => {
  const step = (text: string, done: boolean, doing?: string) => ({ text, done, doing })

  it('projects a single active incomplete checklist across turns and clears once completed', () => {
    const items: Item[] = [
      { kind: 'user', text: 'build it' },
      { kind: 'todo', live: true, lines: [step('step 1', true), step('step 2', false, 'step 2')] },
      { kind: 'assistant', text: 'interrupted' },
      { kind: 'user', text: '继续' },
      {
        kind: 'todo',
        live: true,
        lines: [step('step 1', true), step('step 2', true), step('step 3', false, 'step 3')],
      },
    ]
    expect(activeTodos(items)).toEqual([step('step 1', true), step('step 2', true), step('step 3', false, 'step 3')])
    expect([...visibleInlineTodos(items, true)]).toEqual([])
    expect([...visibleInlineTodos(items, false)]).toEqual([4])

    const finished: Item[] = [
      ...items,
      { kind: 'todo', live: true, lines: [step('step 1', true), step('step 2', true), step('step 3', true)] },
    ]
    expect(isTodoComplete(finished[5].kind === 'todo' ? finished[5].lines : [])).toBe(true)
    expect(activeTodos(finished)).toBeNull()
    expect([...visibleInlineTodos(finished, true)]).toEqual([5])
    expect([...visibleInlineTodos(finished, false)]).toEqual([5])
  })

  it('keeps an earlier completed milestone archived while a new task list is active', () => {
    const items: Item[] = [
      { kind: 'user', text: 'task A' },
      { kind: 'todo', live: true, lines: [step('A1', true), step('A2', true)] },
      { kind: 'assistant', text: 'finished A' },
      { kind: 'user', text: 'task B' },
      { kind: 'todo', live: true, lines: [step('B1', false, 'B1'), step('B2', false)] },
    ]
    expect(activeTodos(items)).toEqual([step('B1', false, 'B1'), step('B2', false)])
    expect([...visibleInlineTodos(items, true)]).toEqual([1])
    expect([...visibleInlineTodos(items, false)]).toEqual([1, 4])
  })

  it('deduplicates consecutive identical completed milestones across turns', () => {
    const done = { kind: 'todo' as const, live: true, lines: [step('A1', true)] }
    const items: Item[] = [{ kind: 'user', text: 't1' }, done, { kind: 'user', text: 't2' }, done]
    expect([...visibleInlineTodos(items, true)]).toEqual([1])
  })
})

function service() {
  const rows: { start: number; end: number; item: Json }[] = []
  let seq = 0
  const asks: Json[] = []
  return {
    asks,
    lose: (to: number) => (seq = to),
    push(item: Json): TimelineTailEvent {
      seq++
      const last = rows[rows.length - 1]
      const same = item.type === 'tool_call' ? rows.find((r) => r.item.callId === item.callId) : undefined
      if (item.type === 'assistant_message' && last?.item.type === item.type) {
        last.item = { ...last.item, text: `${last.item.text as string}${item.text as string}` }
        last.end = seq
      } else if (same) Object.assign(same, { item, end: seq })
      else rows.push({ start: seq, end: seq, item })
      return { epoch: 'e', seq, item: itemOf(item)! }
    },
    page(body: Json): Json {
      asks.push(body)
      const limit = body.limit as number
      const at = (body.cursor as { seq: number } | undefined)?.seq ?? 0
      const from =
        body.direction === 'after'
          ? rows.filter((r) => r.end > at)
          : body.direction === 'before'
            ? rows.filter((r) => r.start < at).slice(-limit)
            : rows.slice(-limit)
      return {
        epoch: 'e',
        reset: body.direction === 'tail',
        hasOlder: from.length > 0 && from[0].start > rows[0].start,
        hasNewer: false,
        startCursor: { epoch: 'e', seq: from[0]?.start ?? seq },
        endCursor: { epoch: 'e', seq },
        entries: from.map((r) => ({ item: r.item, seqStart: r.start, seqEnd: r.end })),
      }
    },
  }
}

describe('refreshTail', () => {
  const user = (n: number) => ({ type: 'user_message', text: `m${n}`, messageId: `m${n}` })
  const say = (text: string) => ({ type: 'assistant_message', text })
  const call = (id: string, status: string) => ({ type: 'tool_call', callId: id, name: 'Bash', status, detail: {} })
  const said = (t: TimelineTailState) =>
    t.items.map((i) => (i.kind === 'tool' ? `${i.callId}:${i.status}` : 'text' in i ? i.text : i.kind))

  async function refresh(
    from: ReturnType<typeof service>,
    shown?: TimelineTailState,
    during: () => TimelineTailEvent[] = () => [],
  ): Promise<TimelineTailState> {
    let current = shown
    const events: TimelineTailEvent[] = []
    const fresh = await refreshTail({
      ask: async (body) => {
        const page = from.page(body)
        for (const e of during()) {
          events.push(e)
          if (current) current = { ...current, ...joinLive(current, e.item, { epoch: e.epoch, seq: e.seq }) }
        }
        return page
      },
      current: () => current,
      events: () => events,
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    return fresh!.timeline
  }

  it('opens with the last few rows, and then asks only for what changed', async () => {
    const from = service()
    from.push(call('early', 'running'))
    for (let n = 0; n < 20; n++) from.push(user(n))
    from.push(call('late', 'running'))
    from.push(say('Wor'))
    const first = await refresh(from)
    expect(first.items).toHaveLength(10)
    expect(first.hasOlder).toBe(true)

    expect((await refresh(from, first)).items).toBe(first.items)

    from.push(say('king'))
    from.push(call('late', 'completed'))
    from.push(call('early', 'completed'))
    from.push(user(20))
    const next = await refresh(from, first)
    expect(from.asks.map((a) => a.direction)).toEqual(['tail', 'after', 'after'])
    expect(said(next)).toEqual([...said(first).slice(0, -2), 'late:completed', 'Working', 'm20'])
    expect(next.startCursor).toEqual(first.startCursor)
  })

  it('joins what is streamed while it asks once', async () => {
    const from = service()
    from.push(user(0))
    const first = await refresh(from)
    from.push(say('a'))
    let more = [say('b'), user(1)]
    const next = await refresh(from, first, () => {
      const events = more.map((item) => from.push(item))
      more = []
      return events
    })
    expect(said(next)).toEqual(['m0', 'ab', 'm1'])
    expect(next.endCursor?.seq).toBe(4)
    expect(from.asks.map((a) => a.direction)).toEqual(['tail', 'after'])
  })

  it('takes the latest rows whole when some between were missed, or the service fell behind', async () => {
    const from = service()
    from.push(user(0))
    const first = await refresh(from)
    from.push(user(1))
    const e = from.push(user(2))
    const holed = { ...first, ...joinLive(first, e.item, { epoch: 'e', seq: e.seq }) }
    expect(holed.gap).toBe(true)
    const whole = await refresh(from, holed)
    expect(said(whole)).toEqual(['m0', 'm1', 'm2'])
    expect(whole.gap).toBe(false)
    expect(from.asks.map((a) => a.direction)).toEqual(['tail', 'tail'])

    from.lose(2)
    await refresh(from, whole)
    expect(from.asks.map((a) => a.direction)).toEqual(['tail', 'tail', 'after', 'tail'])
  })

  it('puts older rows before those shown, each call once and in its place', async () => {
    const from = service()
    from.push(call('early', 'running'))
    for (let n = 0; n < 12; n++) from.push(user(n))
    const first = await refresh(from)
    const e = from.push(call('early', 'completed'))
    const shown = { ...first, ...joinLive(first, e.item, { epoch: 'e', seq: e.seq }) }
    expect(said(shown).at(-1)).toBe('early:completed')
    const all = withOlder(shown, first, from.page(olderAsk(first)))!
    expect(all.items.map((i) => (i.kind === 'tool' ? i.status : i.kind === 'user' && i.text))).toEqual([
      'completed',
      ...Array.from({ length: 12 }, (_, n) => `m${n}`),
    ])
    expect(all.hasOlder).toBe(false)
    expect(withOlder({ ...shown, startCursor: { epoch: 'e', seq: 9 } }, first, from.page(olderAsk(first)))).toBeNull()
  })

  it('knows the task list before the rows loaded', () => {
    const todo = itemOf({ type: 'todo', items: [{ text: 'a', completed: false }] })
    const page = pageOf({ entries: [], earlier: { todo: { type: 'todo', items: [{ text: 'a', completed: false }] } } })
    expect(page.earlier).toEqual({ todo })
    expect(activeTodos([], page.earlier)).toHaveLength(1)
    const done = itemOf({ type: 'todo', items: [{ text: 'a', completed: true }] })!
    expect(activeTodos([done], page.earlier)).toBeNull()
  })
})

describe('applyLiveBatch and indexed tool/compaction lookup', () => {
  it('matches sequential applyLive across mixed events and preserves reference on empty or no-op batches', () => {
    const base: Item[] = [
      { kind: 'user', text: 'start', messageId: 'u0' },
      ...Array.from({ length: 40 }, (_, i): Item => ({
        kind: 'tool',
        callId: `c${i}`,
        name: 'read',
        detailType: 'read',
        status: 'running',
        summary: `/f/${i}.ts`,
        detail: { type: 'read', filePath: `/f/${i}.ts` },
      })),
      { kind: 'compaction', id: 'cmp-1', status: 'loading' },
    ]
    expect(applyLiveBatch(base, [])).toBe(base)
    expect(applyLiveBatch(base, [{ kind: 'assistant', text: '   \n' }])).toBe(base)

    const incoming: Item[] = [
      {
        kind: 'tool',
        callId: 'c3',
        name: 'read',
        detailType: 'read',
        status: 'completed',
        summary: '/f/3.ts',
        detail: {},
      },
      {
        kind: 'tool',
        callId: 'c99',
        name: 'read',
        detailType: 'read',
        status: 'running',
        summary: '/f/99.ts',
        detail: {},
      },
      { kind: 'compaction', id: 'cmp-1', status: 'completed', beforeTokens: 1000, afterTokens: 200 },
      { kind: 'compaction', id: 'cmp-2', status: 'loading' },
      { kind: 'assistant', text: 'Hel' },
      { kind: 'assistant', text: 'lo' },
      {
        kind: 'tool',
        callId: 'c99',
        name: 'read',
        detailType: 'read',
        status: 'completed',
        summary: '/f/99.ts',
        detail: {},
      },
      { kind: 'compaction', id: 'cmp-2', status: 'failed', error: 'boom' },
    ]
    let seq = base
    for (const item of incoming) seq = applyLive(seq, item)
    expect(applyLiveBatch(base, incoming)).toEqual(seq)
  })

  it('keeps branched timelines isolated across >32 indexed tool insertions', () => {
    const base: Item[] = Array.from({ length: 20 }, (_, i): Item => ({
      kind: 'tool',
      callId: `base-${i}`,
      name: 'shell',
      detailType: 'shell',
      status: 'completed',
      summary: `cmd ${i}`,
      detail: {},
    }))
    let branchA = base
    let branchB = base
    for (let i = 0; i < 45; i++) {
      branchA = applyLive(branchA, {
        kind: 'tool',
        callId: `a-${i}`,
        name: 'shell',
        detailType: 'shell',
        status: 'running',
        summary: `a ${i}`,
        detail: {},
      })
      branchB = applyLive(branchB, {
        kind: 'tool',
        callId: `b-${i}`,
        name: 'shell',
        detailType: 'shell',
        status: 'running',
        summary: `b ${i}`,
        detail: {},
      })
    }
    branchA = applyLive(branchA, {
      kind: 'tool',
      callId: 'a-40',
      name: 'shell',
      detailType: 'shell',
      status: 'completed',
      summary: 'a 40 done',
      detail: {},
    })
    branchB = applyLive(branchB, {
      kind: 'tool',
      callId: 'b-40',
      name: 'shell',
      detailType: 'shell',
      status: 'completed',
      summary: 'b 40 done',
      detail: {},
    })
    expect(branchA).toHaveLength(65)
    expect(branchB).toHaveLength(65)
    expect(branchA[60]).toMatchObject({ callId: 'a-40', status: 'completed' })
    expect(branchB[60]).toMatchObject({ callId: 'b-40', status: 'completed' })
  })

  it('tracks index ownership by array identity so immutable outputs never leak owned indexes', async () => {
    const makeTool = (callId: string, status: string): Item => ({
      kind: 'tool',
      callId,
      name: 'shell',
      detailType: 'shell',
      status,
      summary: callId,
      detail: { type: 'shell', command: callId },
    })
    const makeWatched = (callId: string) => {
      let reads = 0
      const item: Item = {
        kind: 'tool',
        callId,
        name: 'shell',
        detailType: 'shell',
        status: 'completed',
        summary: callId,
        detail: { type: 'shell', command: callId },
      }
      Object.defineProperty(item, 'callId', {
        enumerable: true,
        get() {
          reads++
          return callId
        },
      })
      return {
        item,
        reads: () => reads,
        reset: () => {
          reads = 0
        },
      }
    }
    const baseTail = () => Array.from({ length: 19 }, (_, i) => makeTool(`base-${i}`, 'completed'))

    const wSettled = makeWatched('watch-settled')
    const settledItems = settled([wSettled.item, ...baseTail()])
    wSettled.reset()
    const sOut1 = applyLive(settledItems, makeTool('s-new-1', 'running'))
    const sOut2 = applyLive(sOut1, makeTool('s-new-2', 'running'))
    const sBranch = applyLive(settledItems, makeTool('s-branch', 'running'))
    const sOut1Done = applyLive(sOut1, makeTool('s-new-1', 'completed'))
    const sBranchAppend = applyLive(sBranch, makeTool('s-new-1', 'completed'))
    expect(wSettled.reads()).toBe(0)
    expect(settledItems).toHaveLength(20)
    expect(sOut2).toHaveLength(22)
    expect(sOut1Done).toHaveLength(21)
    expect(sOut1Done[20]).toMatchObject({ callId: 's-new-1', status: 'completed' })
    expect(sBranchAppend).toHaveLength(22)
    expect(sBranchAppend[20]).toMatchObject({ callId: 's-branch', status: 'running' })
    expect(sBranchAppend[21]).toMatchObject({ callId: 's-new-1', status: 'completed' })

    const wBatch = makeWatched('watch-batch')
    const batched = applyLiveBatch([wBatch.item, ...baseTail()], [makeTool('b1', 'running'), makeTool('b2', 'running')])
    wBatch.reset()
    const bOut1 = applyLive(batched, makeTool('b3', 'running'))
    const bOut2 = applyLive(bOut1, makeTool('b4', 'running'))
    const bBranch = applyLive(batched, makeTool('b-alt', 'running'))
    const bBranchAppend = applyLive(bBranch, makeTool('b3', 'completed'))
    expect(wBatch.reads()).toBe(0)
    expect(batched).toHaveLength(22)
    expect(bOut2).toHaveLength(24)
    expect(bBranchAppend).toHaveLength(24)
    expect(bBranchAppend[22]).toMatchObject({ callId: 'b-alt', status: 'running' })
    expect(bBranchAppend[23]).toMatchObject({ callId: 'b3', status: 'completed' })

    const wInPlace = makeWatched('watch-inplace')
    const draft: Item[] = [wInPlace.item, ...baseTail()]
    joinLiveInPlace(draft, { epoch: 'e', seq: 20 }, makeTool('p1', 'running'), { epoch: 'e', seq: 21 })
    wInPlace.reset()
    joinLiveInPlace(draft, { epoch: 'e', seq: 21 }, makeTool('p2', 'running'), { epoch: 'e', seq: 22 })
    const j1 = joinLive({ items: draft, endCursor: { epoch: 'e', seq: 22 } }, makeTool('j1', 'running'), {
      epoch: 'e',
      seq: 23,
    })!
    const j2 = joinLive(j1, makeTool('j2', 'running'), { epoch: 'e', seq: 24 })!
    const jBranch = joinLive({ items: draft, endCursor: { epoch: 'e', seq: 22 } }, makeTool('jb', 'running'), {
      epoch: 'e',
      seq: 23,
    })!
    joinLiveInPlace(draft, { epoch: 'e', seq: 22 }, makeTool('p3', 'running'), { epoch: 'e', seq: 23 })
    const j1AfterDraftMut = applyLive(j1.items, makeTool('p3', 'completed'))
    expect(wInPlace.reads()).toBe(0)
    expect(j2.items).toHaveLength(24)
    expect(jBranch.items).toHaveLength(23)
    expect(j1AfterDraftMut).toHaveLength(24)
    expect(j1AfterDraftMut[22]).toMatchObject({ callId: 'j1', status: 'running' })
    expect(j1AfterDraftMut[23]).toMatchObject({ callId: 'p3', status: 'completed' })

    const wSince = makeWatched('watch-since')
    const sinceBase: TimelineTailState = {
      items: settled([wSince.item, ...baseTail()]),
      hasOlder: false,
      startCursor: { epoch: 'e', seq: 1 },
      endCursor: { epoch: 'e', seq: 20 },
    }
    const refreshed = await refreshTail({
      ask: async () => ({
        epoch: 'e',
        reset: false,
        hasNewer: false,
        endCursor: { epoch: 'e', seq: 22 },
        entries: [
          {
            seqStart: 21,
            seqEnd: 21,
            item: { type: 'tool_call', callId: 'since-1', name: 'shell', status: 'running', detail: {} },
          },
          {
            seqStart: 22,
            seqEnd: 22,
            item: { type: 'tool_call', callId: 'since-2', name: 'shell', status: 'running', detail: {} },
          },
        ],
      }),
      current: () => sinceBase,
      events: () => [],
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    const joinedItems = refreshed!.timeline.items
    wSince.reset()
    const a1 = applyLive(joinedItems, makeTool('after-1', 'running'))
    const a2 = applyLive(a1, makeTool('after-2', 'running'))
    const aBranch = applyLive(joinedItems, makeTool('after-branch', 'running'))
    const aBranchAppend = applyLive(aBranch, makeTool('after-1', 'completed'))
    expect(wSince.reads()).toBe(0)
    expect(a2).toHaveLength(24)
    expect(aBranchAppend).toHaveLength(24)
    expect(aBranchAppend[22]).toMatchObject({ callId: 'after-branch', status: 'running' })
    expect(aBranchAppend[23]).toMatchObject({ callId: 'after-1', status: 'completed' })
  })

  it('refreshes the first turn summary when an unseen tool is updated in place', async () => {
    const page = {
      epoch: 'ep',
      hasOlder: true,
      leadingTurnKey: 'u:one',
      leadingTurnPrefix: { steps: 1, dockedSteps: 0, blocked: true, lastToolFailed: false },
      entries: [{ seqStart: 3, seqEnd: 3, item: { type: 'assistant_message', text: 'Done' } }],
    }
    const tail = pageOf(page)
    const asks: unknown[] = []
    const fresh = await refreshTail({
      ask: async ({ direction }) => {
        asks.push(direction)
        return direction === 'after'
          ? {
              epoch: 'ep',
              reset: false,
              entries: [{ seqStart: 2, seqEnd: 4, item: { type: 'tool_call', status: 'completed', callId: 'a' } }],
            }
          : {
              ...page,
              endCursor: { epoch: 'ep', seq: 4 },
              leadingTurnPrefix: { ...page.leadingTurnPrefix, blocked: false },
            }
      },
      current: () => tail,
      events: () => [],
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    expect(asks).toEqual(['after', 'tail'])
    expect(fresh?.timeline.leadingTurnPrefix?.blocked).toBe(false)
    expect(fresh?.timeline.endCursor?.seq).toBe(4)
  })

  it('keeps more than 200 rows and a concurrent older page when refreshing an unseen running call', async () => {
    const prefix = { steps: 42, dockedSteps: 0, blocked: true, runningCallIds: ['early'], lastToolFailed: false }
    const entries = Array.from({ length: 290 }, (_, i) => ({
      seqStart: i + 4,
      seqEnd: i + 4,
      item: { type: 'tool_call', callId: 'c' + i, status: 'completed' },
    }))
    const page = { epoch: 'ep', hasOlder: true, leadingTurnKey: 'u:one', leadingTurnPrefix: prefix }
    let current: TimelineTailState = pageOf({ ...page, entries: entries.slice(40) })
    const first = current.items[0]
    const asks: unknown[] = []
    const fresh = await refreshTail({
      ask: async ({ direction, leadingTurnCursor }) => {
        asks.push([direction, leadingTurnCursor])
        if (asks.length === 1) {
          current = {
            ...current,
            ...withOlder(current, current, {
              ...page,
              leadingTurnPrefix: { ...prefix, steps: 2 },
              entries: entries.slice(0, 40),
            }),
          }
        }
        return {
          epoch: 'ep',
          reset: false,
          endCursor: { epoch: 'ep', seq: 294 },
          entries: [{ seqStart: 2, seqEnd: 294, item: { type: 'tool_call', callId: 'early', status: 'completed' } }],
          refreshedTurnPrefix: {
            steps: asks.length === 1 ? 42 : 2,
            dockedSteps: 0,
            blocked: false,
            lastToolFailed: false,
          },
        }
      },
      current: () => current,
      events: () => [],
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    expect(asks).toEqual([
      ['after', { epoch: 'ep', seq: 44 }],
      ['after', { epoch: 'ep', seq: 4 }],
    ])
    expect(fresh?.timeline.items).toHaveLength(290)
    expect(fresh?.timeline.items[40]).toBe(first)
    expect(fresh?.timeline.startCursor?.seq).toBe(4)
    expect(fresh?.timeline.leadingTurnPrefix).toMatchObject({ steps: 2, blocked: false })
  })

  it('parses turnSubagents and leadingTurnKey across pageOf, joinSince, and withOlder', async () => {
    const liveSnap = (revision: number, phase: string, turns: Record<string, unknown>, epoch = 'e1') => ({
      parentAgentId: 'p1',
      epoch,
      revision,
      live: {
        phase,
        crownMode: phase === 'active' ? 'single' : 'settled',
        suppressLastTurnSettled: phase === 'active',
        waitingOnWorkers: false,
        waveKey: `p1:wave:${revision}`,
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
    const group = (turnKey: string, startSeq: number, endSeq: number, key: string) => ({
      turnKey,
      startSeq,
      endSeq,
      hasRunningTool: false,
      entries: [
        {
          key,
          kind: 'worker',
          childId: key.slice(2),
          seq: 1,
          status: 'completed',
          origin: 'worker',
          title: key,
          provider: 'codex',
          clickable: true,
          firstSeenOrder: 0,
        },
      ],
    })

    const tail = pageOf({
      epoch: 'e1',
      hasOlder: true,
      leadingTurnKey: 'u:m2',
      leadingTurnPrefix: { steps: 1, dockedSteps: 0, blocked: false, lastToolFailed: false },
      turnSubagents: liveSnap(5, 'active', { 'u:m2': group('u:m2', 10, 15, 'w:w2') }),
      entries: [{ seqStart: 12, seqEnd: 12, item: { type: 'assistant_message', text: 'mid turn tail' } }],
    })
    expect(tail.leadingTurnKey).toBe('u:m2')
    expect(tail.leadingTurnPrefix?.steps).toBe(1)
    expect(tail.turnSubagents?.revision).toBe(5)
    expect(Object.keys(tail.turnSubagents?.turns ?? {})).toEqual(['u:m2'])

    const afterRefreshed = await refreshTail({
      ask: async () => ({
        epoch: 'e1',
        reset: false,
        hasNewer: false,
        endCursor: { epoch: 'e1', seq: 13 },
        turnSubagents: liveSnap(6, 'settled', { 'u:m3': group('u:m3', 13, 13, 'w:w3') }),
        entries: [{ seqStart: 13, seqEnd: 13, item: { type: 'user_message', text: 'next', messageId: 'm3' } }],
      }),
      current: () => tail,
      events: () => [],
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    expect(afterRefreshed!.timeline.leadingTurnKey).toBe('u:m2')
    expect(afterRefreshed!.timeline.leadingTurnPrefix).toBe(tail.leadingTurnPrefix)
    expect(afterRefreshed!.timeline.turnSubagents?.revision).toBe(6)
    expect(afterRefreshed!.timeline.turnSubagents?.live.phase).toBe('settled')
    expect(Object.keys(afterRefreshed!.timeline.turnSubagents?.turns ?? {}).sort()).toEqual(['u:m2', 'u:m3'])

    const older = withOlder(afterRefreshed!.timeline, afterRefreshed!.timeline, {
      epoch: 'e1',
      hasOlder: false,
      turnSubagents: liveSnap(3, 'hidden', { 'u:m1': group('u:m1', 1, 9, 'w:w1') }),
      entries: [
        { seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'turn 1', messageId: 'm1' } },
        { seqStart: 10, seqEnd: 10, item: { type: 'user_message', text: 'turn 2', messageId: 'm2' } },
      ],
    })!
    expect(older.leadingTurnKey).toBeUndefined()
    expect(older.leadingTurnPrefix).toBeUndefined()
    expect(older.turnSubagents?.revision).toBe(6)
    expect(older.turnSubagents?.live.phase).toBe('settled')
    expect(Object.keys(older.turnSubagents?.turns ?? {}).sort()).toEqual(['u:m1', 'u:m2', 'u:m3'])

    const rewound = await refreshTail({
      ask: async () => ({
        epoch: 'e1.1',
        reset: true,
        hasNewer: false,
        startCursor: { epoch: 'e1.1', seq: 1 },
        endCursor: { epoch: 'e1.1', seq: 1 },
        entries: [{ seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'fresh', messageId: 'm0' } }],
      }),
      current: () => older,
      events: () => [],
      stale: () => false,
      keepUnconfirmed: (_, record) => record,
    })
    expect(rewound!.timeline.turnSubagents).toBeUndefined()
    expect(rewound!.timeline.leadingTurnKey).toBeUndefined()
    expect(rewound!.timeline.leadingTurnPrefix).toBeUndefined()
  })
})
