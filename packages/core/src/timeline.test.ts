import { describe, expect, it } from 'vitest'
import { applyLive, COMPACTED, COMPACTING, itemOf, type Item, pageOf, settled } from './timeline'

const live = (rows: unknown[]): Item[] =>
  rows.reduce<Item[]>((items, row) => {
    const item = itemOf(row)
    return item ? applyLive(items, item) : items
  }, [])

describe('itemOf', () => {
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
})

describe('applyLive', () => {
  it('appends text deltas to the row being written', () => {
    const items = live([
      { type: 'user_message', text: 'hi', messageId: 'm1' },
      { type: 'assistant_message', text: 'Hel' },
      { type: 'assistant_message', text: 'lo' },
      { type: 'reasoning', text: 'a' },
      { type: 'reasoning', text: 'b' },
    ])
    expect(items).toEqual([
      { kind: 'user', text: 'hi', messageId: 'm1', at: undefined },
      { kind: 'assistant', text: 'Hello', at: undefined },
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

  it('keeps the last of a run of retries', () => {
    const items = live([
      { type: 'notification', message: 'API retry 1/10 · 529 overloaded_error · 1000 ms' },
      { type: 'notification', message: 'API retry 2/10 · 529 overloaded_error · 2000 ms' },
    ])
    expect(items).toEqual([expect.objectContaining({ kind: 'retry', attempt: 2 })])
  })
})

describe('settled', () => {
  it('folds compactions but keeps other rows as they are', () => {
    const rows: Item[] = [
      { kind: 'assistant', text: 'a' },
      { kind: 'assistant', text: 'b' },
      { kind: 'notice', message: COMPACTING },
      { kind: 'notice', message: COMPACTING },
    ]
    expect(settled(rows)).toEqual([rows[0], rows[1], { kind: 'notice', message: COMPACTING }])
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
