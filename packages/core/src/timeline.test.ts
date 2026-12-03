import { describe, expect, it } from 'vitest'
import {
  applyLive,
  COMPACTED,
  COMPACTING,
  type Cursor,
  cutBefore,
  itemOf,
  type Item,
  joinLive,
  pageOf,
  settled,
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
      { kind: 'notice', message: COMPACTED },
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
      { kind: 'notice', message: COMPACTING },
      { kind: 'notice', message: COMPACTING },
    ]
    expect(settled(rows)).toEqual([
      rows[0],
      rows[4],
      rows[3],
      rows[5],
      rows[6],
      rows[7],
      { kind: 'notice', message: COMPACTING },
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
