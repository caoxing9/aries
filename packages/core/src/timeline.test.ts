import { describe, expect, it } from 'vitest'
import {
  activeTodos,
  applyLive,
  type Cursor,
  cutBefore,
  isTodoComplete,
  itemOf,
  type Item,
  joinLive,
  mergeTimelineTail,
  pageOf,
  settled,
  visibleInlineTodos,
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
  // As the clients do: each event joined unless the rows already hold it.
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
    // ` wor` and `ld` were still queued for this client when the page was taken.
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
    // Docked view: zero incomplete cards inline; undocked view: only the latest incomplete card inline.
    expect([...visibleInlineTodos(items, true)]).toEqual([])
    expect([...visibleInlineTodos(items, false)]).toEqual([4])

    const finished: Item[] = [
      ...items,
      { kind: 'todo', live: true, lines: [step('step 1', true), step('step 2', true), step('step 3', true)] },
    ]
    expect(isTodoComplete(finished[5].kind === 'todo' ? finished[5].lines : [])).toBe(true)
    expect(activeTodos(finished)).toBeNull()
    // Once completed, the settled milestone archives inline once (old incomplete card stays hidden).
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
