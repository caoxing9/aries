import { describe, expect, it } from 'vitest'
import { type Item, pageOf, parseOrchestrationDelivery, stableItemId, withOlder } from './timeline'
import type { TurnSubagent, TurnSubagentsSnapshot } from './turnSubagents'
import {
  artifacts,
  changes,
  clearLiveTurnStart,
  commandShown,
  describe as describeSummary,
  foldAs,
  formatTurnMeta,
  isOrchestrationTool,
  isTrivialTurn,
  lastTurnStart,
  linesOf,
  liveTurnKey,
  made,
  resolveLiveTurnStart,
  turns,
  rowKey,
  sameSlice,
  sameTurnMeta,
  shortPath,
  summarize,
  turnArtifacts,
  turnHumanStartedAt,
  turnMade,
  turnStart,
  turnStartedAt,
  workChanges,
  workSummary,
} from './fold'

const tool = (id: string, kind: string, status: string, path: string, detail: Record<string, unknown> = {}): Item => ({
  kind: 'tool',
  callId: id,
  name: kind,
  detailType: kind,
  status,
  summary: path,
  detail: { type: kind, ...detail },
})
const emptyPrefix = { steps: 0, dockedSteps: 0, blocked: false, lastToolFailed: false }
const said = (text: string): Item => ({ kind: 'assistant', text })
const asked = (text: string): Item => ({ kind: 'user', text })
const keys = (
  items: Item[],
  running: boolean,
  choice: Record<string, boolean> = {},
  display: 'quiet' | 'stream' = 'stream',
) => foldAs(items, running, choice, display).map(rowKey)
const edit = (id: string, path: string, diff: string) =>
  tool(id, 'edit', 'completed', path, { filePath: path, unifiedDiff: diff })
const wrote = (id: string, path: string) => tool(id, 'write', 'completed', path, { filePath: path, content: 'x' })

describe('fold', () => {
  it('keeps compaction visible outside settled tool groups', () => {
    const items: Item[] = [
      asked('review'),
      tool('a', 'read', 'completed', 'src/a.rs'),
      { kind: 'compaction', status: 'completed' },
      said('done'),
    ]
    for (const mode of ['quiet', 'stream'] as const) {
      expect(keys(items, false, {}, mode)).toContain('2')
    }
  })

  it('folds three calls in a row into one line, not two', () => {
    const three = [
      tool('a', 'shell', 'completed', 'ls'),
      tool('b', 'read', 'completed', 'a'),
      tool('c', 'shell', 'completed', 'pwd'),
      said('done'),
    ]
    const rows = foldAs(three, true, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['g:a', '3'])
    expect(rows[0]).toMatchObject({ kind: 'group', group: { start: 0, end: 3, open: false } })
  })

  it('shows a call still going under its line', () => {
    const items = [
      tool('a', 'shell', 'completed', 'ls'),
      tool('b', 'shell', 'completed', 'ls'),
      tool('c', 'shell', 'running', 'ls'),
    ]
    const rows = foldAs(items, true, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['g:a', '2'])
    expect(rows[1]).toMatchObject({ kind: 'item', grouped: true })
    expect(keys(items, true, { a: true })).toEqual(['g:a', '0', '1', '2'])
  })

  it('makes a done turn one line, its reply and its changes', () => {
    const items = [
      asked('fix it'),
      said('Let me look.'),
      tool('a', 'read', 'completed', 'src/a.rs'),
      { kind: 'reasoning', text: 'hm' } as Item,
      edit('b', 'src/a.rs', '@@\n-old\n+new\n+more'),
      said('Fixed.'),
    ]
    expect(keys(items, false, {}, 'quiet')).toEqual(['0', '1', 'g:a', '5', 'c:w:a'])
    expect(keys(items, false, { a: true }, 'quiet')).toEqual(['0', '1', 'g:a', '2', '3', '4', '5', 'c:w:a'])
    const rows = foldAs(items, false, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['0', 'w:a', '5', 'c:w:a'])
    expect(rows[2]).toMatchObject({ kind: 'item', index: 5, turnEnd: true })
    expect(keys(items, false, { 'w:a': true })).toEqual(['0', 'w:a', '1', '2', '3', '4', '5', 'c:w:a'])
  })

  it('folds each finished turn to its final reply while keeping its prompt, clock, and nested choices', () => {
    const items: Item[] = [
      { kind: 'user', text: 'fix', messageId: 'one' },
      said('Looking'),
      { kind: 'reasoning', text: 'check' },
      edit('a', 'src/a.rs', '@@\n-old\n+new'),
      said('Fixed'),
      { kind: 'user', text: 'review', messageId: 'two' },
      said('Reading'),
      said('Approved'),
    ]
    const turnFolds = { defaultOpen: false, overrides: {} }
    for (const display of ['quiet', 'stream'] as const) {
      const choices = { a: true, 'w:a': true }
      const original = foldAs(items, false, choices, display)
      const folded = foldAs(items, false, choices, display, { turnFolds })
      expect(folded.map(rowKey)).toEqual(['0', 'top:tm:one', '4', 'c:w:a', '5', 'top:tm:two', '7'])
      expect(folded[1]).toMatchObject({ meta: { id: 'tm:one', fold: { open: false } } })
      expect(folded[2]).toMatchObject({ turnEnd: true, turnMeta: { reply: 4, steps: 1 } })
      const opened = foldAs(items, false, choices, display, {
        turnFolds: { defaultOpen: false, overrides: { 'tm:one': true } },
      })
      expect(opened[1]).toMatchObject({ meta: { id: 'tm:one', fold: { open: true } } })
      expect(opened.filter((row) => row.kind !== 'turn-meta').map(rowKey)).toEqual(
        original.map(rowKey).filter((key) => key !== '6'),
      )
      expect(foldAs(items, false, choices, display, { turnFolds }).map(rowKey)).toEqual(folded.map(rowKey))
      expect(foldAs(items, false, choices, display)).toEqual(original)
      const top = foldAs(items, false, choices, display, { turnFolds, turnDuration: 'top-left' })
      expect(top.map(rowKey)).toEqual(folded.map(rowKey))
    }
  })

  it('keeps a single disclosure above the steps in both conversation modes and after individual toggles', () => {
    const items: Item[] = [
      { kind: 'user', text: 'go', messageId: 'go', at: '2026-12-01T10:00:00Z' },
      tool('a', 'read', 'completed', 'a'),
      { kind: 'assistant', text: 'done', at: '2026-12-01T10:00:37Z' },
    ]
    for (const turnDuration of ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'off'] as const) {
      const full = foldAs(items, false, {}, 'quiet', {
        turnDuration,
        turnFolds: { defaultOpen: true, overrides: {} },
      })
      expect(full.filter((row) => row.kind === 'turn-meta')).toHaveLength(1)
      expect(full[2]).toMatchObject({ kind: 'turn-meta', position: 'top', meta: { took: 37, fold: { open: true } } })
      expect(full.at(-1)).toMatchObject({ turnMeta: { took: 37, fold: { open: true } } })
      for (const open of [false, true]) {
        const rows = foldAs(items, false, {}, 'quiet', {
          turnDuration,
          turnFolds: { defaultOpen: true, overrides: { 'tm:go': open } },
        })
        const meta = { took: 37, fold: { open } }
        expect(rows.filter((row) => row.kind === 'turn-meta')).toHaveLength(1)
        expect(rows[2]).toMatchObject({ kind: 'turn-meta', position: 'top', meta })
        expect(rows.at(-1)).toMatchObject({ turnEnd: true, turnMeta: meta })
      }
    }
  })

  it('folds a paginated reply before the prompt arrives and preserves a manual toggle across pages', () => {
    const prompt = { type: 'user_message', text: 'go', messageId: 'one', at: '2026-12-01T10:00:00Z' }
    const tail = pageOf({
      epoch: 'ep',
      hasOlder: true,
      leadingTurnKey: 'u:one',
      leadingTurnPrefix: { ...emptyPrefix, startedAt: prompt.at },
      entries: [
        { seq: 3, item: { type: 'assistant_message', text: 'Checking' } },
        { seq: 4, item: { type: 'assistant_message', text: 'Done', at: '2026-12-01T10:00:37Z' } },
      ],
    })
    const full = withOlder(tail, tail, {
      epoch: 'ep',
      entries: [
        { seq: 1, item: prompt },
        { seq: 2, item: { type: 'assistant_message', text: 'Looking' } },
      ],
    })!
    for (const display of ['quiet', 'stream'] as const) {
      const turnFolds = { defaultOpen: false, overrides: {} }
      const opened = { defaultOpen: false, overrides: { 'tm:u:one': true } }
      for (const page of [tail, full]) {
        const options = { leadingTurnKey: page.leadingTurnKey, leadingTurnPrefix: page.leadingTurnPrefix, turnFolds }
        const rows = foldAs(page.items, false, {}, display, options)
        expect(rows.slice(-2).map(rowKey)).toEqual(['top:tm:u:one', 's:ep:4'])
        expect(rows.at(-2)).toMatchObject({ meta: { took: 37, fold: { open: false } } })
        expect(rows.map(rowKey)).not.toContain('s:ep:3')
        const visible = foldAs(page.items, false, {}, display, { ...options, turnFolds: opened })
        expect(visible.filter((row) => row.kind === 'turn-meta')).toHaveLength(1)
        expect(visible.map(rowKey)).toContain('s:ep:3')
      }
      const missing = foldAs(tail.items, false, {}, display, { turnFolds, leadingTurnKey: tail.leadingTurnKey })
      expect(missing.map(rowKey)).toContain('s:ep:3')
    }
  })

  it('requires a known human turn for folding a partial page and respects live and failed work', () => {
    const items = [said('Checking'), said('Done')]
    const turnFolds = { defaultOpen: false, overrides: {} }
    const options = { leadingTurnKey: 's:ep:1', leadingTurnPrefix: emptyPrefix, turnFolds }
    expect(foldAs(items, false, {}, 'quiet', options).map(rowKey)).toEqual(['top:tm:s:ep:1', '1'])
    for (const leadingTurnKey of ['head', undefined]) {
      expect(foldAs(items, false, {}, 'quiet', { ...options, leadingTurnKey }).map(rowKey)).toEqual(['0', '1'])
    }
    for (const flags of [{ settling: true }, { liveSubagents: true }, { keepLastTurnOpen: true }]) {
      expect(foldAs(items, false, {}, 'quiet', { ...options, ...flags }).map(rowKey)).toEqual(['0', '1'])
    }
    expect(foldAs(items, true, {}, 'quiet', options).map(rowKey)).toEqual(['0', '1'])
    const failed = [tool('a', 'read', 'failed', 'file'), ...items]
    expect(foldAs(failed, false, {}, 'quiet', options)).toEqual(foldAs(failed, false, {}, 'quiet'))
  })

  it('does not reuse a later prompt’s fold override for an older page with the same message id', () => {
    const page = pageOf({
      epoch: 'ep',
      leadingTurnKey: 'u:repeat',
      leadingTurnPrefix: emptyPrefix,
      entries: [
        { seq: 2, item: { type: 'assistant_message', text: 'First progress' } },
        { seq: 3, item: { type: 'assistant_message', text: 'First reply' } },
        { seq: 4, item: { type: 'user_message', text: 'Middle', messageId: 'mid' } },
        { seq: 5, item: { type: 'assistant_message', text: 'Middle reply' } },
        { seq: 6, item: { type: 'user_message', text: 'Again', messageId: 'repeat' } },
        { seq: 7, item: { type: 'assistant_message', text: 'Second progress' } },
        { seq: 8, item: { type: 'assistant_message', text: 'Second reply' } },
      ],
    })
    const turnFolds = { defaultOpen: true, overrides: { 'tm:u:repeat': false } }
    const options = { leadingTurnKey: page.leadingTurnKey, leadingTurnPrefix: page.leadingTurnPrefix, turnFolds }
    const first = page.items.slice(0, 4)
    const keysOf = (items: Item[]) => foldAs(items, false, {}, 'quiet', options).map(rowKey)
    const initial = ['top:tm:u:repeat', 's:ep:3', 'u:mid', 's:ep:5']
    expect(keysOf(first)).toEqual(initial)
    expect(keysOf(page.items)).toEqual(['s:ep:2', 's:ep:3', 'u:mid', 's:ep:5', 'u:repeat', 'top:tm:u:repeat', 's:ep:8'])
    expect(keysOf(first)).toEqual(initial)
  })

  it('keeps timing and step totals across injected messages, missing message IDs and appended turns', () => {
    const startedAt = '2026-12-01T10:00:00Z'
    const leadingTurnKey = 's:ep:1'
    const turnFolds = { defaultOpen: false, overrides: {} }
    const tail = pageOf({
      epoch: 'ep',
      leadingTurnKey,
      leadingTurnPrefix: { ...emptyPrefix, startedAt, steps: 2, dockedSteps: 1 },
      entries: [
        { seq: 4, item: { type: 'user_message', source: 'orchestration', text: 'Report', at: '2026-12-01T10:00:21Z' } },
        { seq: 5, item: { type: 'tool_call', status: 'completed', callId: 'c' } },
        { seq: 6, item: { type: 'assistant_message', text: 'Done', at: '2026-12-01T10:00:37Z' } },
      ],
    })
    const full = withOlder(tail, tail, {
      epoch: 'ep',
      entries: [
        { seq: 1, item: { type: 'user_message', text: 'Go', at: startedAt } },
        { seq: 2, item: { type: 'tool_call', status: 'completed', callId: 'a', detail: { type: 'sub_agent' } } },
        { seq: 3, item: { type: 'tool_call', status: 'completed', callId: 'b' } },
      ],
    })!
    for (const dockedSubagents of [false, true]) {
      for (const page of [tail, { ...tail, items: [...tail.items, asked('Next')] }, full]) {
        const rows = foldAs(page.items, false, {}, 'quiet', { ...page, turnFolds, dockedSubagents })
        const meta = rows.find((row) => row.kind === 'turn-meta')?.meta
        expect(meta).toMatchObject({ id: 'tm:s:ep:1', took: 37, steps: dockedSubagents ? 2 : 3 })
        if (page.leadingTurnPrefix) expect(meta?.startedAt).toBe(Date.parse(startedAt))
      }
    }
  })

  it('keeps interrupted and unresolved work visible until a successful retry, including on cached rows', () => {
    const turnFolds = { defaultOpen: false, overrides: {} }
    const options = { turnFolds, leadingTurnKey: 'u:one', leadingTurnPrefix: emptyPrefix }
    const tail = [said('Checking'), said('Done')]
    const retried = [tool('a', 'shell', 'completed', 'retry'), ...tail]
    const interrupted = { ...options, leadingTurnPrefix: { ...emptyPrefix, blocked: true } }
    const failed = { ...options, leadingTurnPrefix: { ...emptyPrefix, lastToolFailed: true } }
    expect(foldAs(tail, false, {}, 'quiet', options).map(rowKey)).toContain('top:tm:u:one')
    for (const changed of [interrupted, failed]) {
      expect(foldAs(tail, false, {}, 'quiet', changed).map(rowKey)).toEqual(['0', '1'])
    }
    expect(foldAs(retried, false, {}, 'quiet', failed).map(rowKey)).toContain('top:tm:u:one')
    expect(foldAs(retried, false, {}, 'quiet', interrupted).map(rowKey)).not.toContain('top:tm:u:one')
  })

  it('retains result cards and a single top toggle when a partial page contains tools', () => {
    const items = [
      edit('a', 'src/a.rs', '@@\n-old\n+new'),
      wrote('b', 'chart.pdf'),
      tool('c', 'write', 'completed', 'plan.md', {
        filePath: 'plan.md',
        artifact: { userFacing: true, summary: 'Plan' },
      }),
      said('Done'),
    ]
    for (const turnDuration of ['top-left', 'top-right'] as const) {
      const rows = foldAs(items, false, {}, 'quiet', {
        turnDuration,
        leadingTurnKey: 'u:one',
        leadingTurnPrefix: {
          ...emptyPrefix,
          startedAt: '2026-12-01T10:00:00Z',
          latestMs: Date.parse('2026-12-01T10:00:36Z'),
        },
        turnFolds: { defaultOpen: false, overrides: {} },
      })
      expect(rows.map((row) => row.kind)).toEqual(['turn-meta', 'item', 'changes', 'made', 'artifacts'])
      expect(rows[0]).toMatchObject({ position: 'top', meta: { id: 'tm:u:one', steps: 3, took: 36 } })
    }
  })

  it('leaves active, incomplete, broken and single-reply turns alone', () => {
    const turnFolds = { defaultOpen: false, overrides: {} }
    const items = [asked('go'), said('Looking'), said('Done')]
    for (const options of [{ settling: true }, { liveSubagents: true }, { keepLastTurnOpen: true }]) {
      expect(foldAs(items, false, {}, 'quiet', { ...options, turnFolds })).toEqual(foldAs(items, false, {}, 'quiet'))
    }
    expect(foldAs(items, true, {}, 'quiet', { turnFolds })).toEqual(foldAs(items, true, {}, 'quiet'))
    const incomplete: Item[][] = [
      [asked('go'), said('yes')],
      [said('partial'), said('later')],
      [asked('go'), said('Looking'), said('   ')],
      [asked('go'), said('Looking'), tool('a', 'read', 'completed', 'a')],
      [asked('go'), tool('a', 'read', 'running', 'a'), said('Looking')],
      [asked('go'), tool('a', 'read', 'canceled', 'a'), said('Stopped')],
      [asked('go'), tool('a', 'read', 'failed', 'a'), said('Failed')],
      [...items, { kind: 'retry', attempt: 1, max: 2, error: 'network', delayMs: 1000 }],
      [...items, { kind: 'error', message: 'boom' }],
      [...items, { kind: 'user', source: 'peer', text: 'Update' }],
    ]
    for (const turn of incomplete) {
      expect(foldAs(turn, false, {}, 'quiet', { turnFolds })).toEqual(foldAs(turn, false, {}, 'quiet'))
    }
    const streaming = [...items, ...items.map((item) => ({ ...item }))]
    expect(foldAs(streaming, true, {}, 'quiet', { turnFolds }).map(rowKey)).toEqual([
      '0',
      'top:tm:#0',
      '2',
      '3',
      '4',
      '5',
    ])
  })

  it('allows a failed command to recover before the final reply', () => {
    const turnFolds = { defaultOpen: false, overrides: {} }
    const failed = tool('a', 'shell', 'failed', 'build')
    const passed = tool('b', 'shell', 'completed', 'build')
    const resolved = [asked('build'), failed, said('Retrying'), passed, said('Done')]
    const unresolved = [asked('build'), passed, failed, said('Failed')]
    for (const display of ['quiet', 'stream'] as const) {
      expect(foldAs(resolved, false, {}, display, { turnFolds }).map(rowKey)).toEqual(['0', 'top:tm:#0', '4'])
      expect(foldAs(unresolved, false, {}, display, { turnFolds })).toEqual(foldAs(unresolved, false, {}, display))
    }
  })

  it('keeps other speakers and status messages in a folded turn', () => {
    const items: Item[] = [
      asked('go'),
      said('Starting'),
      { kind: 'user', source: 'peer', text: 'Update' },
      { kind: 'notice', message: 'notice' },
      { kind: 'compaction', status: 'completed' },
      { kind: 'handoff', fromProvider: 'claude', toProvider: 'codex' },
      said('Done'),
    ]
    const folded = foldAs(items, false, {}, 'quiet', {
      turnFolds: { defaultOpen: true, overrides: { 'tm:#0': false } },
    })
    expect(folded.map(rowKey)).toEqual(['0', 'top:tm:#0', '2', '3', '4', '5', '6'])
  })

  it('shows a live turn step by step, or quietly its words and a line for each run of steps', () => {
    const items = [asked('go'), said('Looking'), tool('a', 'shell', 'running', 'ls')]
    expect(keys(items, true)).toEqual(['0', '1', '2'])
    expect(keys(items, true, {}, 'quiet')).toEqual(['0', '1', 'g:a'])
    items.push(said('Now the tests'), tool('b', 'shell', 'running', 'cargo test'))
    expect(keys(items, true, {}, 'quiet')).toEqual(['0', '1', 'g:a', '3', 'g:b'])
    expect(keys(items, true, { a: true }, 'quiet')).toEqual(['0', '1', 'g:a', '2', '3', 'g:b'])
    items.push(said('All green'))
    expect(keys(items, true, {}, 'quiet')).toEqual(['0', '1', 'g:a', '3', 'g:b', '5'])
    expect(keys([asked('go')], true, {}, 'quiet')).toEqual(['0'])
  })

  it('keeps an error of a quiet turn in sight, and folds thinking alone into a disclosure row', () => {
    const failed = [asked('go'), tool('a', 'shell', 'completed', 'ls'), { kind: 'error', message: 'boom' } as Item]
    expect(keys(failed, false, {}, 'quiet')).toEqual(['0', 'g:a', '2', 'bottom:tm:#0'])
    const thought = [asked('hi'), { kind: 'reasoning', text: 'hm' } as Item, said('Hello')]
    expect(keys(thought, false, {}, 'quiet')).toEqual(['0', 'th:#0', '2'])
  })

  it('keeps a turn that broke open, to show where it ended', () => {
    const items = [asked('go'), tool('a', 'shell', 'canceled', 'ls')]
    expect(keys(items, false)).toEqual(['0', '1', 'bottom:tm:#0'])
  })

  it('keeps a turn that ended without a reply open, so what it said can still be read', () => {
    const items: Item[] = [
      asked('go'),
      said('Looking.'),
      tool('a', 'shell', 'completed', 'ls'),
      tool('b', 'shell', 'completed', 'pwd'),
      tool('c', 'shell', 'completed', 'git status'),
      { kind: 'compaction', status: 'completed' },
      said('The fix is pushed and the checks are running.'),
      tool('d', 'shell', 'failed', 'gh pr edit'),
    ]
    expect(keys(items, false)).toEqual(['0', '1', 'g:a', '5', '6', '7', 'bottom:tm:#0'])
    items.push(said('Done.'))
    expect(keys(items, false)).toEqual(['0', 'w:a', '5', '8'])
  })

  it('finds the files a turn made, apart from the ones it changed', () => {
    const items = [
      asked('chart my spending'),
      wrote('a', '/w/make_chart.py'),
      wrote('b', '/w/notes.md'),
      wrote('c', '/w/out/summary.pdf'),
      tool('d', 'shell', 'completed', 'python3 make_chart.py 账单-10月.csv -o 10月趋势.png'),
      said('做好了：生成了10月趋势.png，也写了 `/w/out/summary.pdf`。参考了 report.xlsx。'),
    ]
    expect(made(items)).toEqual(['/w/out/summary.pdf', '10月趋势.png'])
    expect(workChanges(items).map((c) => c.path)).toEqual(['/w/make_chart.py', '/w/notes.md'])
    expect(keys(items, false)).toEqual(['0', 'w:a', '5', 'c:w:a', 'm:w:a'])
    expect(keys(items, true).some((k) => k.startsWith('m:'))).toBe(false)
    for (const display of ['quiet', 'stream'] as const) {
      const folded = foldAs(items, false, {}, display, { turnFolds: { defaultOpen: false, overrides: {} } })
      expect(folded.map(rowKey)).toEqual(['0', 'top:tm:#0', '5', 'c:w:a', 'm:w:a'])
    }
  })

  it('keeps historical cards aligned as the tail streams, display options change and older turns load', () => {
    const history: Item[] = [
      asked('write'),
      wrote('', 'chart.pdf'),
      { kind: 'todo', live: true, lines: [{ done: false, text: 'review' }] },
      said('chart.pdf'),
      asked('continue'),
      tool('live', 'shell', 'running', 'pwd'),
    ]
    const initial = foldAs(history, true, {}, 'stream')
    expect(initial.map(rowKey)).toEqual(['0', 'w:#1', '2', '3', 'm:w:#1', '4', '5'])
    const card = initial.find((row) => row.kind === 'made')!
    card.start = 100
    initial.reverse()
    const streamed = [...history, said('working')]
    expect(keys(streamed, true, { 'w:#1': true })).toEqual(['0', 'w:#1', '1', '2', '3', 'm:w:#1', '4', '5', '6'])
    const older = [asked('hello'), said('hi'), ...streamed, said('done')]
    const docked = foldAs(older, true, { '#3': true }, 'quiet', { dockedTodos: true })
    expect(docked.map(rowKey)).toEqual(['0', '1', '2', 'g:#3', '3', '5', 'm:w:#3', '6', 'g:live', '8', '9'])
    expect(docked.find((row) => row.kind === 'made')).toEqual({ kind: 'made', start: 3, end: 6, id: 'w:#3' })
    expect(keys(older, false)).toEqual(['0', '1', '2', 'w:#3', '4', '5', 'm:w:#3', '6', 'w:live', '9'])
  })

  it('reuses serialized tool details and completed card decisions until an item is replaced', () => {
    let serializations = 0
    let artifactReads = 0
    const call = tool('a', 'write', 'completed', 'report.md', {
      toJSON() {
        serializations++
        return { output: 'chart.pdf' }
      },
    })
    if (call.kind !== 'tool') throw new Error('expected tool')
    Object.defineProperty(call.detail, 'artifact', {
      get: () => {
        artifactReads++
        return { userFacing: true }
      },
    })
    const first = asked('go')
    const reply = said('chart.pdf')
    const history = [first, call, reply, asked('next')]
    expect(keys(history, true)).toContain('m:w:a')
    expect(made([call, reply])).toEqual(['chart.pdf'])
    expect(keys([...history, said('streaming')], true)).toContain('a:w:a')
    expect([serializations, artifactReads]).toEqual([1, 1])
    const replaced = [first, call, said('finished'), history[3]]
    expect(keys(replaced, true)).not.toContain('m:w:a')
    expect([serializations, artifactReads]).toEqual([1, 2])
  })

  it('lists a made file once when the call names it in full and the reply by its name', () => {
    const items = [asked('write the report'), wrote('a', '/w/report.html'), said('Done: `report.html`.')]
    expect(made(items)).toEqual(['/w/report.html', 'report.html'])
    expect(turnMade(items, 0, items.length, '/w')).toEqual(['/w/report.html'])
  })

  it('counts by kind, files once, and says it as a sentence', () => {
    const run = [
      tool('a', 'shell', 'completed', 'ls'),
      tool('b', 'shell', 'failed', 'x'),
      edit('c', 'a.rs', '+a'),
      edit('d', 'a.rs', '+b'),
      tool('e', 'read', 'completed', 'b.rs'),
    ]
    const s = summarize(run)
    expect([s.commands, s.edited, s.read, s.failed]).toEqual([2, 1, 1, 1])
    expect(describeSummary(s)).toBe('Ran 2 commands, edited 1 file, read 1 file')
    expect(changes(run)).toEqual([{ path: 'a.rs', added: 2, removed: 0 }])
  })

  it('excludes canceled edits and counts unifiedDiff, legacy flat oldString/newString, and trailing newlines', () => {
    const unifiedEdit = tool('e1', 'edit', 'completed', '/w/big.ts', {
      filePath: '/w/big.ts',
      unifiedDiff: '@@ -250,3 +250,4 @@\n line 250\n-line 251\n+line 251 changed\n+new line\n line 252\n',
    })
    const legacyEdit = tool('e1b', 'edit', 'completed', '/w/legacy.ts', {
      filePath: '/w/legacy.ts',
      oldString: 'old 1\nold 2\n',
      newString: 'new 1\nnew 2\nnew 3\n',
    })
    const canceledEdit = tool('e2', 'edit', 'canceled', '/w/denied.ts', {
      filePath: '/w/denied.ts',
      unifiedDiff: '@@ -1,1 +1,2 @@\n-a\n+b\n+c\n',
      addedLines: 2,
      removedLines: 1,
    })
    const writeWithTrailingNewline = tool('w1', 'write', 'completed', '/w/new.ts', {
      filePath: '/w/new.ts',
      content: 'a\nb\n',
    })

    expect(linesOf(unifiedEdit as Extract<Item, { kind: 'tool' }>)).toEqual([2, 1])
    expect(linesOf(legacyEdit as Extract<Item, { kind: 'tool' }>)).toEqual([3, 2])
    expect(linesOf(writeWithTrailingNewline as Extract<Item, { kind: 'tool' }>)).toEqual([2, 0])
    expect(changes([unifiedEdit, legacyEdit, canceledEdit, writeWithTrailingNewline])).toEqual([
      { path: '/w/big.ts', added: 2, removed: 1 },
      { path: '/w/legacy.ts', added: 3, removed: 2 },
      { path: '/w/new.ts', added: 2, removed: 0 },
    ])
    const [, added, removed] = workSummary([unifiedEdit, legacyEdit, canceledEdit, writeWithTrailingNewline], 0, 4)
    expect([added, removed]).toEqual([7, 3])
  })

  it('shortens commands and paths for a line', () => {
    expect(commandShown('cd /a/b && cd c && cargo test\nmore')).toBe('cargo test')
    expect(shortPath('/Users/me/proj/src/a.rs')).toBe('src/a.rs')
    expect(shortPath('not a path')).toBe('not a path')
  })

  it('shows centered time dividers only on first turn, after 5+ minute gaps, or across days', () => {
    const at = (y: number, m: number, d: number, h: number, min: number, s = 0) =>
      new Date(y, m - 1, d, h, min, s).toISOString()
    const items: Item[] = [
      { kind: 'user', text: 'first', messageId: 'm1', at: at(2026, 12, 1, 16, 30, 0) },
      { kind: 'assistant', text: 'r1', at: at(2026, 12, 1, 16, 31, 0) },
      { kind: 'user', text: 'second', messageId: 'm2', at: at(2026, 12, 1, 16, 34, 0) },
      { kind: 'assistant', text: 'r2', at: at(2026, 12, 1, 16, 34, 15) },
      { kind: 'user', text: 'third', messageId: 'm3', at: at(2026, 12, 1, 16, 40, 15) },
      { kind: 'assistant', text: 'r3', at: at(2026, 12, 1, 23, 59, 0) },
      { kind: 'user', text: 'fourth', messageId: 'm4', at: at(2026, 12, 2, 0, 1, 0) },
      { kind: 'assistant', text: 'r4', at: at(2026, 12, 2, 0, 1, 10) },
    ]
    const times = foldAs(items, false, {}, 'quiet')
      .filter((r) => r.kind === 'time')
      .map((r) => (r.kind === 'time' ? r.id : ''))
    expect(times).toEqual(['m1', 'm3', 'm4'])
  })

  it('decouples process rows from turnMeta across all five turnDuration placements', () => {
    const t0 = '2026-12-01T08:30:00.000Z'
    const tShort = '2026-12-01T08:30:02.000Z'
    const t1 = '2026-12-01T09:16:11.000Z'
    const thoughtTurn: Item[] = [
      { kind: 'user', text: 'design it', messageId: 'm1', at: t0 },
      { kind: 'reasoning', text: 'thinking deeply' },
      { kind: 'assistant', text: 'Done.', at: t1 },
    ]
    const closed = foldAs(thoughtTurn, false, {}, 'quiet')
    expect(closed.map((r) => r.kind)).toEqual(['time', 'item', 'thought', 'item'])
    expect(closed[2]).toMatchObject({ kind: 'thought', id: 'th:m1', open: false })
    expect(closed[3]).toMatchObject({
      kind: 'item',
      index: 2,
      turnEnd: true,
      turnMeta: { took: 2771, steps: 0, hasWork: true, live: false },
    })

    const opened = foldAs(thoughtTurn, false, { 'th:m1': true }, 'quiet')
    expect(opened.map((r) => r.kind)).toEqual(['time', 'item', 'thought', 'item', 'item'])
    expect(opened[3]).toMatchObject({ kind: 'item', index: 1, grouped: true })

    const liveThought = foldAs(thoughtTurn, true, {}, 'quiet')
    expect(liveThought.map((r) => r.kind)).toEqual(['time', 'item', 'thought', 'item'])
    expect(liveThought[2]).toMatchObject({ kind: 'thought', id: 'th:m1', live: true })
    const thinking = foldAs(thoughtTurn.slice(0, 2), true, {}, 'quiet')
    expect(thinking.map((r) => r.kind)).toEqual(['time', 'item', 'thought'])

    const laterThought: Item[] = [
      { kind: 'user', text: 'look', messageId: 'm5', at: t0 },
      { kind: 'assistant', text: 'First,' },
      { kind: 'reasoning', text: 'hmm' },
      { kind: 'assistant', text: 'Then.', at: t1 },
    ]
    expect(foldAs(laterThought, false, {}, 'quiet').map((r) => r.kind)).toEqual([
      'time',
      'item',
      'item',
      'thought',
      'item',
    ])

    const shortPlain: Item[] = [
      { kind: 'user', text: 'hi', messageId: 'm6', at: t0 },
      { kind: 'assistant', text: 'Hello.', at: tShort },
    ]
    for (const display of ['quiet', 'stream'] as const) {
      const done = foldAs(shortPlain, false, {}, display)
      expect(done.map((r) => r.kind)).toEqual(['time', 'item', 'item'])
      const reply = done[2]
      expect(reply.kind === 'item' && reply.turnMeta && isTrivialTurn(reply.turnMeta)).toBe(true)
      expect(foldAs(shortPlain, true, {}, display).some((r) => r.kind === 'thought')).toBe(false)
    }

    const singleGroup: Item[] = [
      { kind: 'user', text: 'check', messageId: 'm2', at: t0 },
      tool('c1', 'read', 'completed', 'a.ts'),
      { kind: 'assistant', text: 'Checked.', at: t1 },
    ]
    const singleQuiet = foldAs(singleGroup, false, {}, 'quiet')
    expect(singleQuiet[2]).toMatchObject({ kind: 'group' })
    expect(singleQuiet[2].kind === 'group' && 'took' in singleQuiet[2].group).toBe(false)
    expect(singleQuiet[3]).toMatchObject({
      kind: 'item',
      index: 2,
      turnEnd: true,
      turnMeta: { took: 2771, steps: 1, hasWork: true, live: false },
    })

    const singleStream = foldAs(singleGroup, false, {}, 'stream')
    expect(singleStream[2]).toMatchObject({ kind: 'work' })
    expect(singleStream[2].kind === 'work' && 'took' in singleStream[2].group).toBe(false)
    expect(singleStream[3]).toMatchObject({
      kind: 'item',
      index: 2,
      turnEnd: true,
      turnMeta: { took: 2771, steps: 1, hasWork: true },
    })

    for (const turnDuration of ['top-left', 'top-right'] as const) {
      const topLive = foldAs(thoughtTurn.slice(0, 2), true, {}, 'quiet', { turnDuration })
      expect(topLive.map((r) => r.kind)).toEqual(['time', 'item', 'turn-meta', 'thought'])
      expect(topLive[2]).toMatchObject({ kind: 'turn-meta', position: 'top', meta: { live: true } })

      const topDone = foldAs(singleGroup, false, {}, 'quiet', { turnDuration })
      expect(topDone.map((r) => r.kind)).toEqual(['time', 'item', 'turn-meta', 'group', 'item'])
      expect(topDone[2]).toMatchObject({
        kind: 'turn-meta',
        position: 'top',
        meta: { took: 2771, steps: 1, hasWork: true, live: false },
      })
      expect(topDone[4]).not.toHaveProperty('turnMeta')
    }

    const offDone = foldAs(singleGroup, false, {}, 'quiet', { turnDuration: 'off' })
    expect(offDone.map((r) => r.kind)).toEqual(['time', 'item', 'group', 'item'])
    expect(offDone[3]).toMatchObject({ kind: 'item', turnMeta: { steps: 1, hasWork: true } })

    const toolOnly: Item[] = [
      { kind: 'user', text: 'run', messageId: 'm7', at: t0 },
      { ...(tool('c2', 'shell', 'completed', 'ls') as Extract<Item, { kind: 'tool' }>), at: t1 },
    ]
    const toolOnlyBottom = foldAs(toolOnly, false, {}, 'quiet', { turnDuration: 'bottom-left' })
    expect(toolOnlyBottom.map((r) => r.kind)).toEqual(['time', 'item', 'group', 'turn-meta'])
    expect(toolOnlyBottom[3]).toMatchObject({ kind: 'turn-meta', position: 'bottom', meta: { took: 2771, steps: 1 } })

    expect(formatTurnMeta({ took: 2771, steps: 1 }, true)).toBe('用时 46m 11s · 1 步')
    expect(formatTurnMeta({ took: 2771, steps: 1 }, true, false)).toBe('1 步')
    expect(formatTurnMeta({ took: 2771, steps: 1 }, false, true)).toBe('Took 46m 11s · 1 step')
    expect(
      sameTurnMeta(
        toolOnlyBottom[3].kind === 'turn-meta' ? toolOnlyBottom[3].meta : undefined,
        toolOnlyBottom[3].kind === 'turn-meta' ? { ...toolOnlyBottom[3].meta } : undefined,
      ),
    ).toBe(true)
    expect(sameSlice(singleGroup, singleGroup, 0, singleGroup.length)).toBe(true)
    expect(sameSlice(singleGroup, [...singleGroup], 0, singleGroup.length)).toBe(true)

    const partialLive: Item[] = [
      { kind: 'reasoning', text: 'Deep analysis…' },
      { ...(tool('c-mid', 'read', 'running', 'a.ts') as Extract<Item, { kind: 'tool' }>), at: t1 },
    ]
    const topPartial = foldAs(partialLive, true, {}, 'quiet', { turnDuration: 'top-left' })
    expect(topPartial[0]).toMatchObject({ kind: 'time' })
    expect(topPartial[1]).toMatchObject({ kind: 'turn-meta', position: 'top', meta: { live: true, steps: 1 } })
    expect(turnStartedAt(partialLive, 0, partialLive.length)).toBe(Date.parse(t1))

    const settlingTop = foldAs(singleGroup, false, {}, 'stream', { turnDuration: 'top-left', settling: true })
    expect(settlingTop.find((r) => r.kind === 'turn-meta')).toMatchObject({
      kind: 'turn-meta',
      position: 'top',
      meta: { live: false, took: 2771, steps: 1 },
    })
    const settlingBottom = foldAs(singleGroup, false, {}, 'stream', { turnDuration: 'bottom-left', settling: true })
    expect(settlingBottom.find((r) => r.kind === 'item' && r.index === 2)).toMatchObject({
      turnMeta: { live: false, took: 2771, steps: 1 },
    })

    const narrationBeforeTool: Item[] = [
      { kind: 'user', text: 'check', messageId: 'm8', at: t0 },
      { kind: 'assistant', text: 'Checking now.', at: t0 },
      { kind: 'notice', message: 'Compacted' },
      { ...(tool('c3', 'shell', 'completed', 'ls') as Extract<Item, { kind: 'tool' }>), at: t1 },
    ]
    const narrationRows = foldAs(narrationBeforeTool, false, {}, 'quiet', { turnDuration: 'bottom-left' })
    const interimRow = narrationRows.find((r) => r.kind === 'item' && r.index === 1)
    expect(interimRow).not.toHaveProperty('turnMeta')
    expect(narrationRows[narrationRows.length - 1]).toMatchObject({
      kind: 'turn-meta',
      position: 'bottom',
      meta: { took: 2771, steps: 1 },
    })

    const untimedToolOnly: Item[] = [asked('run'), tool('c4', 'shell', 'completed', 'ls')]
    const untimedRows = foldAs(untimedToolOnly, false, {}, 'quiet', { turnDuration: 'bottom-left' })
    expect(untimedRows[untimedRows.length - 1]).toMatchObject({
      kind: 'turn-meta',
      position: 'bottom',
      meta: { steps: 1 },
    })

    const untimedFailed: Item[] = [
      asked('run'),
      tool('c5', 'shell', 'completed', 'ls'),
      { kind: 'error', message: 'boom' },
    ]
    const untimedCanceled: Item[] = [asked('run'), tool('c6', 'shell', 'canceled', 'ls')]
    for (const turnDuration of ['bottom-left', 'bottom-right'] as const) {
      expect(foldAs(untimedFailed, false, {}, 'quiet', { turnDuration }).at(-1)).toMatchObject({
        kind: 'turn-meta',
        position: 'bottom',
        meta: { steps: 1 },
      })
      expect(foldAs(untimedCanceled, false, {}, 'stream', { turnDuration }).at(-1)).toMatchObject({
        kind: 'turn-meta',
        position: 'bottom',
        meta: { steps: 1 },
      })
    }

    const startMs = Date.parse('2026-12-08T02:00:00Z')
    const deltaItems1: Item[] = [
      { kind: 'user', text: 'stream', messageId: 'm-stream' },
      { kind: 'assistant', text: 'Hel', at: '2026-12-08T02:00:00Z' },
    ]
    const key1 = liveTurnKey(deltaItems1, lastTurnStart(deltaItems1))
    expect(
      resolveLiveTurnStart(
        'agent-mono',
        key1,
        turnHumanStartedAt(deltaItems1, 0),
        turnStartedAt(deltaItems1, 0, deltaItems1.length),
        startMs + 1000,
      ),
    ).toBe(startMs)

    const deltaItems2: Item[] = [
      { kind: 'user', text: 'stream', messageId: 'm-stream' },
      { kind: 'assistant', text: 'Hello world', at: '2026-12-08T02:00:12Z' },
    ]
    expect(
      resolveLiveTurnStart(
        'agent-mono',
        liveTurnKey(deltaItems2, lastTurnStart(deltaItems2)),
        turnHumanStartedAt(deltaItems2, 0),
        turnStartedAt(deltaItems2, 0, deltaItems2.length),
        startMs + 12_000,
      ),
    ).toBe(startMs)

    const humanAt = Date.parse('2026-12-08T01:59:55Z')
    expect(resolveLiveTurnStart('agent-mono', key1, humanAt, startMs + 12_000, startMs + 12_000)).toBe(humanAt)

    const run1At = Date.parse('2026-12-08T08:00:00Z')
    const run2At = Date.parse('2026-12-08T12:00:00Z')
    const offPageRun1: Item[] = [{ kind: 'reasoning', text: 'Morning work…' }]
    const offPageRun2: Item[] = [{ kind: 'reasoning', text: 'Noon work…' }]

    expect(resolveLiveTurnStart('agent-repeat', liveTurnKey(offPageRun1, 0), undefined, undefined, run1At)).toBe(run1At)
    clearLiveTurnStart('agent-repeat')
    expect(resolveLiveTurnStart('agent-repeat', liveTurnKey(offPageRun2, 0), undefined, undefined, run2At)).toBe(run2At)
    clearLiveTurnStart('agent-repeat')

    expect(
      resolveLiveTurnStart(
        'agent-repeat-hint',
        liveTurnKey(offPageRun1, 0),
        undefined,
        undefined,
        run1At,
        '2026-12-08T07:59:50Z',
      ),
    ).toBe(Date.parse('2026-12-08T07:59:50Z'))
    expect(
      resolveLiveTurnStart(
        'agent-repeat-hint',
        liveTurnKey(offPageRun2, 0),
        undefined,
        undefined,
        run2At,
        '2026-12-08T11:59:50Z',
      ),
    ).toBe(Date.parse('2026-12-08T11:59:50Z'))
    clearLiveTurnStart('agent-repeat-hint')

    const promptAt = Date.parse('2026-12-08T09:00:00Z')
    const pageWithPrompt: Item[] = [
      { kind: 'user', text: 'audit all modules', messageId: 'm-sub', at: '2026-12-08T09:00:00Z' },
      {
        ...(tool('call-1', 'read', 'completed', 'a.ts') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:10Z',
      },
      {
        ...(tool('call-2', 'read', 'completed', 'b.ts') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:12Z',
      },
    ]
    const pagePromptEvicted: Item[] = [
      {
        ...(tool('call-1', 'read', 'completed', 'a.ts') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:10Z',
      },
      {
        ...(tool('call-2', 'read', 'completed', 'b.ts') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:12Z',
      },
      {
        ...(tool('call-3', 'shell', 'running', 'npm test') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:18Z',
      },
    ]
    const pageToolShifted: Item[] = [
      {
        ...(tool('call-2', 'read', 'completed', 'b.ts') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:12Z',
      },
      {
        ...(tool('call-3', 'shell', 'running', 'npm test') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:18Z',
      },
      {
        ...(tool('call-4', 'shell', 'running', 'tsc') as Extract<Item, { kind: 'tool' }>),
        at: '2026-12-08T09:00:20Z',
      },
    ]
    const now16 = promptAt + 16_000
    const now18 = promptAt + 18_000
    const now20 = promptAt + 20_000

    const s0 = resolveLiveTurnStart(
      'parent-1:sub-1',
      liveTurnKey(pageWithPrompt, lastTurnStart(pageWithPrompt)),
      turnHumanStartedAt(pageWithPrompt, 0),
      turnStartedAt(pageWithPrompt, 0, pageWithPrompt.length),
      now16,
    )
    expect(Math.floor((now16 - s0) / 1000)).toBe(16)

    const s1 = resolveLiveTurnStart(
      'parent-1:sub-1',
      liveTurnKey(pagePromptEvicted, lastTurnStart(pagePromptEvicted)),
      turnHumanStartedAt(pagePromptEvicted, 0),
      turnStartedAt(pagePromptEvicted, 0, pagePromptEvicted.length),
      now18,
    )
    expect(s1).toBe(promptAt)
    expect(Math.floor((now18 - s1) / 1000)).toBe(18)

    const s2 = resolveLiveTurnStart(
      'parent-1:sub-1',
      liveTurnKey(pageToolShifted, lastTurnStart(pageToolShifted)),
      turnHumanStartedAt(pageToolShifted, 0),
      turnStartedAt(pageToolShifted, 0, pageToolShifted.length),
      now20,
    )
    expect(s2).toBe(promptAt)
    expect(Math.floor((now20 - s2) / 1000)).toBe(20)
    clearLiveTurnStart('parent-1:sub-1')
  })

  it('surfaces user-facing artifacts and counts workflow tool calls', () => {
    const items: Item[] = [
      { kind: 'user', text: 'plan it', messageId: 'm1' },
      {
        kind: 'tool',
        callId: 'wf1',
        name: 'Workflow',
        detailType: 'workflow',
        status: 'completed',
        summary: 'Audit modules',
        detail: { type: 'workflow', description: 'Audit modules' },
      },
      {
        kind: 'tool',
        callId: 'a1',
        name: 'write_file',
        detailType: 'write',
        status: 'completed',
        summary: 'plan.md',
        detail: {
          type: 'write',
          filePath: 'plan.md',
          artifact: { summary: 'Rollout plan for approval', userFacing: true, requestFeedback: true },
        },
      },
      {
        kind: 'tool',
        callId: 'a2',
        name: 'write_file',
        detailType: 'write',
        status: 'completed',
        summary: 'internal.md',
        detail: {
          type: 'write',
          filePath: 'internal.md',
          artifact: { summary: 'Internal note', userFacing: false, requestFeedback: false },
        },
      },
      { kind: 'assistant', text: 'Plan ready.' },
    ]
    const s = summarize(items)
    expect(s.workflows).toBe(1)
    expect(describeSummary(s)).toContain('1 workflow')
    expect(artifacts(items)).toEqual([{ path: 'plan.md', summary: 'Rollout plan for approval', requestFeedback: true }])
    expect(turnArtifacts(items, 1, items.length, '/w/proj')).toEqual([
      { path: '/w/proj/plan.md', summary: 'Rollout plan for approval', requestFeedback: true },
    ])
    const rows = foldAs(items, false, {}, 'quiet')
    expect(rows.some((r) => r.kind === 'artifacts')).toBe(true)
    const folded = foldAs(items, false, {}, 'quiet', { turnFolds: { defaultOpen: false, overrides: {} } })
    expect(folded.find((r) => r.kind === 'artifacts')).toEqual(rows.find((r) => r.kind === 'artifacts'))
  })

  it('omits docked incomplete todos without fracturing quiet/stream tool groups and keeps completed milestones', () => {
    const tool = (id: string): Item => ({
      kind: 'tool',
      callId: id,
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: `cmd ${id}`,
      detail: { type: 'shell', command: `cmd ${id}` },
    })
    const items: Item[] = [
      { kind: 'user', text: 'start' },
      tool('c1'),
      {
        kind: 'todo',
        live: true,
        lines: [
          { done: true, text: 'a' },
          { done: false, text: 'b', doing: 'b' },
        ],
      },
      tool('c2'),
      tool('c3'),
      { kind: 'assistant', text: 'paused' },
      { kind: 'user', text: 'continue' },
      {
        kind: 'todo',
        live: true,
        lines: [
          { done: true, text: 'a' },
          { done: true, text: 'b' },
        ],
      },
      { kind: 'assistant', text: 'done' },
    ]
    const quietDocked = foldAs(items, false, {}, 'quiet', { dockedTodos: true })
    const turn1Groups = quietDocked.filter((r) => r.kind === 'group')
    expect(turn1Groups).toHaveLength(1)
    const todoRows = quietDocked.filter((r) => r.kind === 'item' && items[r.index]?.kind === 'todo')
    expect(todoRows.map((r) => (r.kind === 'item' ? r.index : -1))).toEqual([7])

    const streamLive = foldAs(items.slice(0, 5), true, {}, 'stream', { dockedTodos: true })
    expect(streamLive.filter((r) => r.kind === 'group')).toHaveLength(1)
    expect(streamLive.some((r) => r.kind === 'item' && items[r.index]?.kind === 'todo')).toBe(false)
  })

  it('folds multi-wave orchestration callbacks and interim narrations into one human turn', () => {
    const items: Item[] = [
      { kind: 'user', messageId: 'm-human', text: 'Run stage 1 and stage 2 in parallel, review, and merge.' },
      tool('d1', 'shell', 'completed', 'aries delegate', {
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
        },
      }),
      { kind: 'assistant', text: 'Dispatched 4 workers across stage 1 and stage 2.' },
      {
        kind: 'user',
        messageId: 'm-orch-1',
        source: 'orchestration',
        text: 'Coalesced results from 2 workers\n- Stage 2A (antigravity/gemini-4-neon) · completed\n- Stage 2B (codex/teable-ai-gateway/gpt-6.2-astra) · completed',
        orchestration: {
          workers: [
            {
              workerId: 'w2a',
              label: 'Stage 2A',
              provider: 'antigravity',
              model: 'gemini-4-neon',
              status: 'completed',
              group: 'stage2',
            },
            {
              workerId: 'w2b',
              label: 'Stage 2B',
              provider: 'codex',
              model: 'teable-ai-gateway/gpt-6.2-astra',
              status: 'completed',
              group: 'stage2',
            },
          ],
        },
      },
      { kind: 'assistant', text: 'Stage 2 merged locally, waiting on review.' },
      {
        kind: 'user',
        messageId: 'm-orch-2',
        source: 'orchestration',
        text: 'Worker result: Stage 2 Review (B3 WorkingMark + B1.1 DiffView) (parker, interrupted)',
        orchestration: {
          workers: [
            {
              workerId: 'w2r',
              label: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
              provider: 'parker',
              model: 'claude-opus-5-5',
              status: 'interrupted',
              error: 'permission check failed',
            },
          ],
        },
      },
      { kind: 'assistant', text: 'All two stages merged into main cleanly.' },
    ]

    const settled = foldAs(items, false, {}, 'quiet')
    expect(settled.some((r) => r.kind === 'item' && (r.index === 3 || r.index === 5))).toBe(false)
    expect(settled[settled.length - 1]).toMatchObject({ kind: 'item', index: 6, turnEnd: true })

    const rail = turns(items, (s) => s.split('\n')[0])
    expect(rail).toHaveLength(1)
    expect(rail[0]?.reply).toContain('All two stages merged into main cleanly.')
  })

  it('reads canonical orchestration.workers from parseOrchestrationDelivery without legacy text scraping', () => {
    expect(
      parseOrchestrationDelivery({
        orchestration: undefined,
      }),
    ).toEqual([])
    expect(
      parseOrchestrationDelivery({
        orchestration: { kind: 'execution_recovery', workers: [] },
      }),
    ).toEqual([])
    expect(
      parseOrchestrationDelivery({
        orchestration: {
          workers: [
            { workerId: '', label: 'Stage 1A: foldAs', provider: 'codex', model: 'gpt-6.2-astra', status: 'completed' },
            {
              workerId: '',
              label: 'Stage 1B: Mobile',
              provider: 'antigravity',
              model: 'claude-opus-5-5',
              status: 'interrupted',
            },
          ],
        },
      }),
    ).toEqual([
      { workerId: '', label: 'Stage 1A: foldAs', provider: 'codex', model: 'gpt-6.2-astra', status: 'completed' },
      {
        workerId: '',
        label: 'Stage 1B: Mobile',
        provider: 'antigravity',
        model: 'claude-opus-5-5',
        status: 'interrupted',
      },
    ])
  })

  it('preserves execution, deliverable, and capability projections in historical deliveries', () => {
    const parsed = parseOrchestrationDelivery({
      orchestration: {
        workers: [
          {
            workerId: 'w-review',
            label: 'Reviewer',
            provider: 'codex',
            status: 'completed',
            workerState: {
              phase: 'completed',
              deliverable: { kind: 'worktree', owner: 'user', actionable: true, settledReason: undefined },
              capabilities: { canRetrySamePolicy: false, canChangeModeLive: true },
            },
          },
        ],
      },
    })
    expect(parsed[0].workerState).toEqual({
      phase: 'completed',
      deliverable: { kind: 'worktree', owner: 'user', actionable: true, settledReason: undefined },
      capabilities: { canRetrySamePolicy: false, canChangeModeLive: true },
    })
  })

  it('surfaces sub_agent and workflow calls in quiet mode without losing preceding reasoning', () => {
    const items: Item[] = [
      { kind: 'user', text: 'audit repo', messageId: 'm-sub-1' },
      { kind: 'reasoning', text: 'Plan the parallel audit' },
      tool('c-sub', 'sub_agent', 'completed', 'Explore auth'),
      tool('c-wf', 'workflow', 'completed', 'Run audit script'),
      tool('c-sh', 'shell', 'completed', 'pnpm test'),
      { kind: 'assistant', text: 'All done.' },
    ]
    const folded = foldAs(items, false, {}, 'quiet')
    expect(folded.map((r) => r.kind)).toEqual(['item', 'thought', 'item', 'item', 'group', 'item'])
    expect(folded[2]).toMatchObject({ kind: 'item', index: 2, grouped: false })
    expect(folded[3]).toMatchObject({ kind: 'item', index: 3, grouped: false })
  })

  it('bounds turns() preview work on huge replies without splitting surrogate pairs', () => {
    const emojiReply = `### ${'🚀'.repeat(250)}${'x'.repeat(60_000)}`
    const out = turns([asked('launch'), said(emojiReply)], (s) => s)
    expect(out).toHaveLength(1)
    expect(Array.from(out[0].reply).length).toBeLessThanOrEqual(220)
    expect(out[0].reply).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(out[0].reply.startsWith('🚀🚀🚀')).toBe(true)
  })

  it('keeps rowKeys stable across withOlder prepends for existing items, groups, thoughts, and cards', () => {
    const tailPayload = {
      epoch: 'ep1',
      hasOlder: true,
      entries: [
        { seqStart: 10, seqEnd: 10, item: { type: 'user_message', text: 'turn 2', at: '2026-12-01T10:00:00Z' } },
        { seqStart: 11, seqEnd: 11, item: { type: 'reasoning', text: 'plan step 2' } },
        {
          seqStart: 12,
          seqEnd: 12,
          item: {
            type: 'tool_call',
            callId: '',
            name: 'write',
            status: 'completed',
            detail: { type: 'write', filePath: 'out.pdf', content: 'x' },
            at: '2026-12-01T10:00:05Z',
          },
        },
        {
          seqStart: 13,
          seqEnd: 13,
          item: { type: 'assistant_message', text: 'Created out.pdf', at: '2026-12-01T10:00:10Z' },
        },
        {
          seqStart: 14,
          seqEnd: 14,
          item: { type: 'user_message', text: 'turn 3', messageId: 'm3', at: '2026-12-01T10:20:00Z' },
        },
        { seqStart: 15, seqEnd: 15, item: { type: 'reasoning', text: 'thinking' } },
        { seqStart: 16, seqEnd: 16, item: { type: 'assistant_message', text: 'Done 3', at: '2026-12-01T10:20:05Z' } },
      ],
    }
    const olderPayload = {
      epoch: 'ep1',
      hasOlder: false,
      entries: [
        { seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'turn 1', at: '2026-12-01T09:00:00Z' } },
        { seqStart: 2, seqEnd: 2, item: { type: 'assistant_message', text: 'Reply 1', at: '2026-12-01T09:00:10Z' } },
      ],
    }

    const initial = pageOf(tailPayload)
    for (const display of ['quiet', 'stream'] as const) {
      const rowsBefore = foldAs(initial.items, false, {}, display)
      const keysBefore = rowsBefore.map(rowKey)
      expect(new Set(keysBefore).size).toBe(keysBefore.length)

      const merged = withOlder(initial, initial, olderPayload)!
      expect(merged).not.toBeNull()
      const rowsAfter = foldAs(merged.items, false, {}, display)
      const keysAfter = rowsAfter.map(rowKey)
      expect(new Set(keysAfter).size).toBe(keysAfter.length)

      for (const k of keysBefore) {
        expect(keysAfter).toContain(k)
      }
      expect(keysAfter.slice(-keysBefore.length)).toEqual(keysBefore)
    }
  })

  it('matches fresh uncached foldAs across incremental streaming flushes, choice mutations, and options', () => {
    const base: Item[] = [
      { kind: 'user', text: 't1', messageId: 'm1', at: '2026-12-01T08:00:00Z' },
      tool('c1', 'read', 'completed', 'a.ts'),
      edit('c2', 'a.ts', '@@ -1,1 +1,1 @@\n-a\n+b'),
      { kind: 'assistant', text: 'r1', at: '2026-12-01T08:01:00Z' },
      { kind: 'user', text: 't2', messageId: 'm2', at: '2026-12-01T08:10:00Z' },
      { kind: 'reasoning', text: 'deep thought' },
      { kind: 'assistant', text: 'r2', at: '2026-12-01T08:11:00Z' },
    ]
    const freshClone = (arr: Item[]): Item[] => arr.map((it) => ({ ...it }))
    const choice: Record<string, boolean> = {}

    for (const display of ['quiet', 'stream'] as const) {
      const f1 = [
        ...base,
        { kind: 'user' as const, text: 'live', messageId: 'm3', at: '2026-12-01T08:20:00Z' },
        said('a'),
      ]
      expect(foldAs(f1, true, choice, display)).toEqual(foldAs(freshClone(f1), true, { ...choice }, display))

      const f2 = [...f1.slice(0, -1), said('ab')]
      expect(foldAs(f2, true, choice, display)).toEqual(foldAs(freshClone(f2), true, { ...choice }, display))

      choice['c1'] = true
      choice['w:c1'] = true
      choice['th:m2'] = true
      expect(foldAs(f2, false, choice, display, { turnDuration: 'top-left' })).toEqual(
        foldAs(freshClone(f2), false, { ...choice }, display, { turnDuration: 'top-left' }),
      )
      delete choice['c1']
      delete choice['w:c1']
      delete choice['th:m2']
    }
  })

  it('keeps made() fast on pathological inputs', () => {
    const t0 = Date.now()
    const evilMade = made([wrote('w1', 'chart.pdf'), said(`${'.'.repeat(30_000)}a`)])
    expect(evilMade).toEqual(['chart.pdf'])
    expect(Date.now() - t0).toBeLessThan(100)
  })

  it('identifies orchestration tool calls from canonical detail.orch and surfaces them in quiet mode without swallowing notices or splitting peer/limit messages', () => {
    const brief = (
      actions: string[],
      flags: Partial<{ docked: boolean; isEvidence: boolean; isSettle: boolean; isError: boolean; peer: boolean }> = {},
    ) => ({
      actions,
      primaryAction: actions[0],
      docked: flags.docked ?? false,
      isEvidence: flags.isEvidence ?? false,
      isSettle: flags.isSettle ?? false,
      isError: flags.isError ?? false,
      peer: flags.peer ?? false,
    })
    const mcp = (id: string, name: string, detail: Record<string, unknown>, status = 'completed'): Item => ({
      kind: 'tool',
      callId: id,
      name,
      detailType: 'unknown',
      status,
      summary: '',
      detail,
    })

    expect(
      isOrchestrationTool(
        mcp('1', 'aries_orch', { type: 'unknown', orch: brief(['delegate'], { docked: true, isEvidence: true }) }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        mcp('2', 'mcp__aries_orch__aries_orch', {
          type: 'unknown',
          orch: brief(['spawn'], { docked: true, isEvidence: true }),
        }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        mcp('3', 'aries_orch.aries_orch', {
          type: 'unknown',
          orch: brief(['wait'], { docked: true, isEvidence: true }),
        }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        mcp('4', 'aries-orch.aries_orch', {
          type: 'unknown',
          orch: brief(['send'], { docked: true, isEvidence: true }),
        }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        mcp('5', 'aries_orch', {
          type: 'unknown',
          orch: brief(['apply'], { docked: true, isEvidence: true, isSettle: true }),
        }),
      ),
    ).toBe(true)
    expect(isOrchestrationTool(mcp('6', 'aries_orch', { type: 'unknown', orch: brief([], { docked: true }) }))).toBe(
      true,
    )
    expect(isOrchestrationTool(mcp('8', 'aries_orch', { type: 'unknown', orch: brief(['status']) }))).toBe(false)
    expect(isOrchestrationTool(mcp('9', 'aries_orch', { type: 'unknown', orch: brief(['targets']) }))).toBe(false)
    expect(
      isOrchestrationTool(mcp('10', 'aries_orch', { type: 'unknown', orch: brief(['read'], { isEvidence: true }) })),
    ).toBe(false)
    expect(
      isOrchestrationTool(mcp('11', 'aries_orch', { type: 'unknown', orch: brief(['cleanup'], { isSettle: true }) })),
    ).toBe(false)
    expect(isOrchestrationTool(mcp('12', 'aries_orch', { type: 'unknown', orch: brief(['subagents_list']) }))).toBe(
      false,
    )
    expect(isOrchestrationTool(mcp('13', 'aries_orch', { type: 'unknown', orch: brief(['subagents_delete']) }))).toBe(
      false,
    )
    expect(
      isOrchestrationTool(mcp('14', 'aries_orch', { type: 'unknown', orch: brief(['send'], { peer: true }) })),
    ).toBe(false)
    expect(isOrchestrationTool(mcp('15', 'aries_orch', { type: 'unknown', input: { action: 'delegate' } }))).toBe(false)
    expect(
      isOrchestrationTool(
        tool('r1', 'read', 'completed', '/home/.aries/service/skills/aries-orchestration/SKILL.md', {
          filePath: '/home/.aries/service/skills/aries-orchestration/SKILL.md',
        }),
      ),
    ).toBe(false)
    expect(
      isOrchestrationTool({
        kind: 'tool',
        callId: 's-rg-orch',
        name: 'rg "aries_orch" crates/',
        detailType: 'shell',
        status: 'completed',
        summary: 'rg "aries_orch" crates/',
        detail: { type: 'shell', command: 'rg "aries_orch" crates/' },
      }),
    ).toBe(false)
    expect(
      isOrchestrationTool(
        tool('s1', 'shell', 'running', 'aries delegate --to codex "hi"', {
          command: 'aries delegate --to codex "hi"',
          orch: brief(['delegate'], { docked: true, isEvidence: true }),
        }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        tool('s3', 'shell', 'running', '', {
          command: 'ARIES_AGENT_TOKEN=t /usr/local/bin/aries worker wait w1',
          orch: brief(['wait'], { docked: true, isEvidence: true }),
        }),
      ),
    ).toBe(true)
    expect(
      isOrchestrationTool(
        tool('s4', 'shell', 'completed', '', { command: 'aries worker status', orch: brief(['status']) }),
      ),
    ).toBe(false)
    expect(isOrchestrationTool(tool('s5', 'shell', 'completed', '', { command: 'echo "aries delegate"' }))).toBe(false)
    expect(isOrchestrationTool(asked('aries delegate'))).toBe(false)

    const quietItems: Item[] = [
      asked('delegate it'),
      { kind: 'reasoning', text: 'Need a second pair of eyes' },
      mcp(
        'c-del',
        'mcp__aries_orch__aries_orch',
        { type: 'unknown', orch: brief(['delegate'], { docked: true, isEvidence: true }) },
        'running',
      ),
      mcp('c-st', 'mcp__aries_orch__aries_orch', { type: 'unknown', orch: brief(['status']) }),
      said('Dispatched.'),
    ]
    const quietRows = foldAs(quietItems, true, {}, 'quiet')
    expect(quietRows.map((r) => r.kind)).toEqual(['item', 'thought', 'item', 'group', 'item'])
    expect(quietRows[2]).toMatchObject({ kind: 'item', index: 2, grouped: false })

    const collapsedOrchWithNotice: Item[] = [
      asked('run workers'),
      mcp('c-d1', 'aries_orch', { type: 'unknown', orch: brief(['delegate'], { docked: true, isEvidence: true }) }),
      {
        kind: 'user',
        messageId: 'm-del-1',
        source: 'orchestration',
        text: 'Worker result: Review (codex, failed)',
        orchestration: {
          workers: [{ workerId: 'w1', label: 'Review', provider: 'codex', status: 'failed' }],
        },
      },
      { kind: 'notice', message: 'Worker circuit breaker paused automatic wakeups after repeated failures' },
      said('Paused due to repeated failures.'),
    ]
    const collapsedOrchRows = foldAs(collapsedOrchWithNotice, false, {}, 'quiet')
    expect(collapsedOrchRows.map((r) => r.kind)).toEqual(['item', 'item', 'item', 'item'])
    expect(collapsedOrchRows[1]).toMatchObject({ kind: 'item', index: 1, grouped: false })
    expect(collapsedOrchRows[2]).toMatchObject({ kind: 'item', index: 3, grouped: false })
    expect(collapsedOrchRows[3]).toMatchObject({ kind: 'item', index: 4, turnEnd: true })

    const peerAndLimitItems: Item[] = [
      { kind: 'user', messageId: 'm-h1', text: 'coordinate with backend' },
      said('Sent request to backend thread.'),
      {
        kind: 'user',
        messageId: 'm-peer-1',
        source: 'peer',
        text: 'Backend ready',
        from: { agentId: 'b1', title: 'Backend' },
      },
      { kind: 'error', message: 'usage limit' },
      { kind: 'user', messageId: 'm-lim-1', source: 'limit', text: 'Continue' },
      said('All coordinated.'),
    ]
    const peerRail = turns(peerAndLimitItems, (s) => s)
    expect(peerRail).toHaveLength(1)
    expect(peerRail[0]).toEqual({ index: 0, message: 'coordinate with backend', reply: 'All coordinated.' })
    expect(lastTurnStart(peerAndLimitItems)).toBe(0)
    expect(turnStart(peerAndLimitItems, 5)).toBe(1)

    const trailingCleanupOrch: Item[] = [
      { kind: 'user', messageId: 'm-c1', text: 'implement feature' },
      mcp('c-d2', 'aries_orch', { type: 'unknown', orch: brief(['delegate'], { docked: true, isEvidence: true }) }),
      {
        kind: 'user',
        messageId: 'm-del-2',
        source: 'orchestration',
        text: 'Worker result: Impl (codex, completed)',
        orchestration: {
          workers: [{ workerId: 'w2', label: 'Impl', provider: 'codex', status: 'completed' }],
        },
      },
      said('Merged the feature cleanly.'),
      mcp(
        'c-apply',
        'aries_orch',
        { type: 'unknown', orch: brief(['apply'], { docked: true, isEvidence: true, isSettle: true }) },
        'completed',
      ),
      mcp('c-clean', 'aries_orch', { type: 'unknown', orch: brief(['cleanup'], { isSettle: true }) }, 'completed'),
    ]
    const trailingSettled = foldAs(trailingCleanupOrch, false, {}, 'quiet')
    expect(trailingSettled.find((r) => r.kind === 'item' && r.index === 3)).toMatchObject({
      kind: 'item',
      index: 3,
      turnEnd: true,
    })

    const failedTrailingApply: Item[] = [
      ...trailingCleanupOrch.slice(0, 4),
      mcp(
        'c-apply-fail',
        'aries_orch',
        {
          type: 'unknown',
          orch: brief(['apply'], { docked: true, isEvidence: true, isSettle: true }),
        },
        'failed',
      ),
    ]
    const failedTrailingRows = foldAs(failedTrailingApply, false, {}, 'quiet')
    expect(failedTrailingRows.find((r) => r.kind === 'item' && r.index === 3)).toMatchObject({
      kind: 'item',
      index: 3,
      turnEnd: false,
    })

    const shellTrailingCleanup: Item[] = [
      ...trailingCleanupOrch.slice(0, 4),
      {
        kind: 'tool',
        callId: 'c-shell-apply',
        name: 'Bash',
        detailType: 'shell',
        status: 'completed',
        summary: 'aries worker apply w2',
        detail: {
          type: 'shell',
          command: 'aries worker apply w2',
          orch: brief(['apply'], { isEvidence: true, isSettle: true }),
        },
      },
      {
        kind: 'tool',
        callId: 'c-shell-clean',
        name: 'Bash',
        detailType: 'shell',
        status: 'completed',
        summary: 'aries worker cleanup w2',
        detail: { type: 'shell', command: 'aries worker cleanup w2', orch: brief(['cleanup'], { isSettle: true }) },
      },
    ]
    const shellSettledRows = foldAs(shellTrailingCleanup, false, {}, 'quiet')
    expect(shellSettledRows.find((r) => r.kind === 'item' && r.index === 3)).toMatchObject({
      kind: 'item',
      index: 3,
      turnEnd: true,
    })
  })

  it('prefers deduplicated stableItemId over duplicate messageId for time, turn-meta, thought, and subagents keys', () => {
    const dupPage = pageOf({
      epoch: 'ep1',
      entries: [
        {
          seqStart: 1,
          seqEnd: 1,
          item: { type: 'user_message', text: 'first', messageId: 'dup-1', at: '2026-12-01T08:00:00Z' },
        },
        { seqStart: 2, seqEnd: 2, item: { type: 'reasoning', text: 'first thought' } },
        {
          seqStart: 3,
          seqEnd: 3,
          item: { type: 'assistant_message', text: 'first reply', at: '2026-12-01T08:01:00Z' },
        },
        {
          seqStart: 4,
          seqEnd: 4,
          item: { type: 'user_message', text: 'second', messageId: 'dup-1', at: '2026-12-01T08:15:00Z' },
        },
        { seqStart: 5, seqEnd: 5, item: { type: 'reasoning', text: 'second thought' } },
        {
          seqStart: 6,
          seqEnd: 6,
          item: { type: 'assistant_message', text: 'second reply', at: '2026-12-01T08:16:00Z' },
        },
      ],
    })

    const firstPass = foldAs(dupPage.items, false, {}, 'quiet', { turnDuration: 'top-left' })
    const secondPass = foldAs(dupPage.items, false, {}, 'quiet', { turnDuration: 'top-left' })
    expect(secondPass).toEqual(firstPass)

    const allKeys = firstPass.map(rowKey)
    expect(new Set(allKeys).size).toBe(allKeys.length)

    const timeRows = firstPass.filter((r) => r.kind === 'time')
    const metaRows = firstPass.filter((r) => r.kind === 'turn-meta')
    const thoughtRows = firstPass.filter((r) => r.kind === 'thought')
    expect(timeRows).toHaveLength(2)
    expect(timeRows[0].id).not.toBe(timeRows[1].id)
    expect(metaRows).toHaveLength(2)
    expect(metaRows[0].meta.id).not.toBe(metaRows[1].meta.id)
    expect(thoughtRows).toHaveLength(2)
    expect(thoughtRows[0].id).not.toBe(thoughtRows[1].id)
    expect(liveTurnKey(dupPage.items, 0)).not.toBe(liveTurnKey(dupPage.items, 3))

    const openSecondOnly = foldAs(dupPage.items, false, { [thoughtRows[1].id]: true }, 'quiet')
    const openedThoughts = openSecondOnly.filter((r) => r.kind === 'thought')
    expect(openedThoughts[0]).toMatchObject({ open: false })
    expect(openedThoughts[1]).toMatchObject({ open: true })

    const orchPage = pageOf({
      epoch: 'ep2',
      entries: [
        {
          seqStart: 1,
          seqEnd: 1,
          item: { type: 'user_message', text: 'run 1', messageId: 'dup-orch', at: '2026-12-01T09:00:00Z' },
        },
        {
          seqStart: 2,
          seqEnd: 2,
          item: {
            type: 'user_message',
            text: 'Worker result: Task A (codex, completed)',
            messageId: 'dup-del',
            source: 'orchestration',
            orchestration: {
              workers: [{ workerId: 'w-a', label: 'Task A', provider: 'codex', status: 'completed' }],
            },
          },
        },
        {
          seqStart: 3,
          seqEnd: 3,
          item: { type: 'assistant_message', text: 'done 1', at: '2026-12-01T09:01:00Z' },
        },
        {
          seqStart: 4,
          seqEnd: 4,
          item: { type: 'user_message', text: 'run 2', messageId: 'dup-orch', at: '2026-12-01T09:20:00Z' },
        },
        {
          seqStart: 5,
          seqEnd: 5,
          item: {
            type: 'user_message',
            text: 'Worker result: Task B (codex, completed)',
            messageId: 'dup-del',
            source: 'orchestration',
            orchestration: {
              workers: [{ workerId: 'w-b', label: 'Task B', provider: 'codex', status: 'completed' }],
            },
          },
        },
        {
          seqStart: 6,
          seqEnd: 6,
          item: { type: 'assistant_message', text: 'done 2', at: '2026-12-01T09:21:00Z' },
        },
      ],
    })
    const firstOrchTurnKey = stableItemId(orchPage.items[0])!
    const secondOrchTurnKey = stableItemId(orchPage.items[3])!
    expect(firstOrchTurnKey).not.toBe(secondOrchTurnKey)
    const subSnapshot: TurnSubagentsSnapshot = {
      parentAgentId: 'p1',
      epoch: 'ep2',
      revision: 1,
      live: {
        phase: 'settled',
        crownMode: 'settled',
        suppressLastTurnSettled: false,
        waitingOnWorkers: false,
        waveKey: 'p1:idle',
        active: [],
        completedKeys: [],
        runningCount: 0,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: 0,
        completedCount: 0,
      },
      turns: {
        [firstOrchTurnKey]: {
          turnKey: firstOrchTurnKey,
          startSeq: 1,
          endSeq: 3,
          hasRunningTool: false,
          entries: [
            {
              key: 'w:w-a',
              kind: 'worker',
              childId: 'w-a',
              seq: 1,
              status: 'completed',
              origin: 'worker',
              title: 'Task A',
              provider: 'codex',
              clickable: true,
              firstSeenOrder: 0,
            },
          ],
        },
        [secondOrchTurnKey]: {
          turnKey: secondOrchTurnKey,
          startSeq: 4,
          endSeq: 6,
          hasRunningTool: false,
          entries: [
            {
              key: 'w:w-b',
              kind: 'worker',
              childId: 'w-b',
              seq: 2,
              status: 'completed',
              origin: 'worker',
              title: 'Task B',
              provider: 'codex',
              clickable: true,
              firstSeenOrder: 1,
            },
          ],
        },
      },
    }
    const orchFolded = foldAs(orchPage.items, false, {}, 'quiet', {
      turnDuration: 'top-left',
      dockedSubagents: true,
      turnSubagents: subSnapshot,
    })
    const orchKeys = orchFolded.map(rowKey)
    expect(new Set(orchKeys).size).toBe(orchKeys.length)
    const subRows = orchFolded.filter((r) => r.kind === 'subagents')
    expect(subRows).toHaveLength(2)
    expect(subRows[0].id).not.toBe(subRows[1].id)
    const openSecondSub = foldAs(orchPage.items, false, { [subRows[1].id]: true }, 'quiet', {
      dockedSubagents: true,
      turnSubagents: subSnapshot,
    })
    const toggledSubs = openSecondSub.filter((r) => r.kind === 'subagents')
    expect(toggledSubs[0]).toMatchObject({ open: false })
    expect(toggledSubs[1]).toMatchObject({ open: true })

    const bottomPage = pageOf({
      epoch: 'ep3',
      entries: [
        {
          seqStart: 1,
          seqEnd: 1,
          item: { type: 'user_message', text: 't1', messageId: 'dup-b', at: '2026-12-01T10:00:00Z' },
        },
        {
          seqStart: 2,
          seqEnd: 2,
          item: { type: 'tool_call', callId: 'c-b1', name: 'shell', status: 'completed', detail: {} },
        },
        {
          seqStart: 3,
          seqEnd: 3,
          item: { type: 'user_message', text: 't2', messageId: 'dup-b', at: '2026-12-01T10:20:00Z' },
        },
        {
          seqStart: 4,
          seqEnd: 4,
          item: { type: 'tool_call', callId: 'c-b2', name: 'shell', status: 'completed', detail: {} },
        },
      ],
    })
    const bottomRows = foldAs(bottomPage.items, false, {}, 'quiet', { turnDuration: 'bottom-left' })
    const bottomKeys = bottomRows.map(rowKey)
    expect(new Set(bottomKeys).size).toBe(bottomKeys.length)
    const bottomMeta = bottomRows.filter((r) => r.kind === 'turn-meta')
    expect(bottomMeta).toHaveLength(2)
    expect(bottomMeta[0].meta.id).not.toBe(bottomMeta[1].meta.id)

    const tail = pageOf({
      epoch: 'ep4',
      hasOlder: true,
      entries: [
        {
          seqStart: 10,
          seqEnd: 10,
          item: { type: 'user_message', text: 'later', messageId: 'cross-dup', at: '2026-12-01T12:00:00Z' },
        },
        { seqStart: 11, seqEnd: 11, item: { type: 'reasoning', text: 'later thought' } },
        {
          seqStart: 12,
          seqEnd: 12,
          item: { type: 'assistant_message', text: 'later reply', at: '2026-12-01T12:01:00Z' },
        },
      ],
    })
    const tailKeysBefore = foldAs(tail.items, false, {}, 'quiet', { turnDuration: 'top-left' }).map(rowKey)
    const turnFolds = { defaultOpen: false, overrides: { [liveTurnKey(tail.items, 0)]: true } }
    const merged = withOlder(tail, tail, {
      epoch: 'ep4',
      hasOlder: false,
      entries: [
        {
          seqStart: 1,
          seqEnd: 1,
          item: { type: 'user_message', text: 'earlier', messageId: 'cross-dup', at: '2026-12-01T11:00:00Z' },
        },
        { seqStart: 2, seqEnd: 2, item: { type: 'reasoning', text: 'earlier thought' } },
        {
          seqStart: 3,
          seqEnd: 3,
          item: { type: 'assistant_message', text: 'earlier reply', at: '2026-12-01T11:01:00Z' },
        },
      ],
    })!
    const mergedKeys = foldAs(merged.items, false, {}, 'quiet', { turnDuration: 'top-left' }).map(rowKey)
    expect(new Set(mergedKeys).size).toBe(mergedKeys.length)
    expect(mergedKeys.slice(-tailKeysBefore.length)).toEqual(tailKeysBefore)
    const paged = foldAs(merged.items, false, {}, 'quiet', { turnFolds })
    expect(paged.flatMap((row) => (row.kind === 'turn-meta' && row.meta.fold ? [row.meta.fold.open] : []))).toEqual([
      false,
      true,
    ])
  })

  it('hides native sub-agents and orchestration tools from timeline when dockedSubagents is enabled', () => {
    const items: Item[] = [
      { kind: 'user', text: 'refactor channels', messageId: 'u1', at: '2026-12-28T05:00:00Z' },
      tool('c1', 'shell', 'completed', 'git status'),
      tool('c2', 'read', 'completed', 'src/index.ts'),
      tool('s1', 'sub_agent', 'running', 'Wave 1A Storage'),
      tool('s2', 'sub_agent', 'running', 'Wave 1B Transport'),
      {
        kind: 'tool',
        callId: 'o1',
        name: 'aries_orch',
        status: 'completed',
        summary: 'delegate',
        detailType: 'unknown',
        detail: {
          orch: {
            actions: ['delegate'],
            primaryAction: 'delegate',
            docked: true,
            isEvidence: true,
            isSettle: false,
            isError: false,
            peer: false,
            provider: 'codex',
          },
        },
      },
      { kind: 'assistant', text: 'Parallelizing wave 1.', at: '2026-12-28T05:01:00Z' },
    ]

    const defaultRows = foldAs(items, true, {}, 'quiet')
    expect(defaultRows.some((r) => r.kind === 'item' && items[r.index]?.kind === 'tool')).toBe(true)

    const dockedRows = foldAs(items, true, {}, 'quiet', { dockedSubagents: true })
    expect(dockedRows.filter((r) => r.kind === 'item').map((r) => items[r.index].kind)).toEqual(['user', 'assistant'])
    const groupRow = dockedRows.find((r) => r.kind === 'group')
    expect(groupRow?.kind).toBe('group')
    if (groupRow?.kind === 'group') {
      expect(groupRow.group.dockedSubagents).toBe(true)
      const [summary] = workSummary(items, groupRow.group.start, groupRow.group.end, groupRow.group.dockedSubagents)
      expect(summary.commands).toBe(1)
      expect(summary.read).toBe(1)
      expect(summary.agents).toBe(0)
      expect(summary.other).toBe(0)
    }

    const mkTurnSnapshot = (turns: TurnSubagentsSnapshot['turns']): TurnSubagentsSnapshot => ({
      parentAgentId: 'p1',
      epoch: 'ep1',
      revision: 1,
      live: {
        phase: 'settled',
        crownMode: 'settled',
        suppressLastTurnSettled: false,
        waitingOnWorkers: false,
        waveKey: 'p1:u:idle',
        active: [],
        completedKeys: [],
        runningCount: 0,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: 0,
        completedCount: 0,
      },
      turns,
    })
    const mkEntry = (key: string, over: Partial<TurnSubagent> = {}): TurnSubagent => ({
      key,
      kind: 'worker',
      status: 'completed',
      origin: 'worker',
      title: key,
      provider: 'codex',
      clickable: true,
      firstSeenOrder: 0,
      ...over,
    })

    const withDelivery: Item[] = [
      { kind: 'user', text: 'review', messageId: 'u2', at: '2026-12-28T05:10:00Z' },
      {
        kind: 'tool',
        callId: 'o2',
        name: 'aries_orch',
        status: 'completed',
        summary: 'delegate',
        detailType: 'unknown',
        detail: {
          orch: {
            actions: ['delegate'],
            primaryAction: 'delegate',
            docked: true,
            isEvidence: true,
            isSettle: false,
            isError: false,
            peer: false,
            provider: 'codex',
          },
        },
      },
      {
        kind: 'user',
        text: 'delivered',
        source: 'orchestration',
        orchestration: {
          workers: [{ workerId: 'w1', label: 'Codex Review', provider: 'codex', status: 'completed' }],
        },
      },
      { kind: 'assistant', text: 'All done.', at: '2026-12-28T05:12:00Z' },
    ]
    const w1Entry = mkEntry('w:w1', { childId: 'w1', seq: 1, title: 'Codex Review' })
    const deliverySnapshot = mkTurnSnapshot({
      'u:u2': { turnKey: 'u:u2', startSeq: 1, endSeq: 4, hasRunningTool: false, entries: [w1Entry] },
    })

    const liveDocked = foldAs(withDelivery.slice(0, 3), true, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: deliverySnapshot,
    })
    expect(liveDocked.some((r) => r.kind === 'subagents')).toBe(false)
    expect(liveDocked.filter((r) => r.kind === 'item')).toHaveLength(1)

    const settledDocked = foldAs(withDelivery, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: deliverySnapshot,
    })
    expect(settledDocked.map((r) => r.kind)).toEqual(['time', 'item', 'item', 'subagents'])
    const settledOrchRow = settledDocked.find((r) => r.kind === 'subagents')
    expect(settledOrchRow).toEqual({
      kind: 'subagents',
      id: 'sub:u:u2',
      turnKey: 'u:u2',
      entries: [w1Entry],
      open: false,
    })

    const suppressedWhileLive = foldAs(withDelivery, false, {}, 'quiet', {
      dockedSubagents: true,
      liveSubagents: true,
      turnSubagents: deliverySnapshot,
    })
    expect(suppressedWhileLive.some((r) => r.kind === 'subagents')).toBe(false)
    const unsuppressedAfterSettling = foldAs(withDelivery, false, {}, 'quiet', {
      dockedSubagents: true,
      liveSubagents: false,
      turnSubagents: deliverySnapshot,
    })
    expect(unsuppressedAfterSettling.map((r) => r.kind)).toEqual(['time', 'item', 'item', 'subagents'])

    const completedNative: Item[] = [
      { kind: 'user', text: 'scan layers', messageId: 'u3', at: '2026-12-28T05:20:00Z' },
      tool('c3', 'shell', 'completed', 'git status'),
      tool('s3', 'sub_agent', 'completed', 'Wave 1A Storage'),
      tool('s4', 'sub_agent', 'completed', 'Wave 1B Transport'),
      { kind: 'assistant', text: 'Both waves finished.', at: '2026-12-28T05:22:00Z' },
    ]
    const n1 = mkEntry('n:s3', { kind: 'native', childId: 's3', seq: 1, origin: 'native', title: 'Wave 1A Storage' })
    const n2 = mkEntry('n:s4', { kind: 'native', childId: 's4', seq: 2, origin: 'native', title: 'Wave 1B Transport' })
    const nativeSnapshot = mkTurnSnapshot({
      'u:u3': { turnKey: 'u:u3', startSeq: 1, endSeq: 5, hasRunningTool: false, entries: [n1, n2] },
    })
    const settledNative = foldAs(completedNative, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: nativeSnapshot,
    })
    expect(settledNative.map((r) => r.kind)).toEqual(['time', 'item', 'group', 'item', 'subagents'])
    const focused = foldAs(completedNative, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: nativeSnapshot,
      turnFolds: { defaultOpen: false, overrides: {} },
    })
    expect(focused.map((r) => r.kind)).toEqual(['time', 'item', 'turn-meta', 'item', 'subagents'])
    expect(focused.at(-1)).toEqual(settledNative.at(-1))
    const subRow = settledNative.find((r) => r.kind === 'subagents')
    expect(subRow?.kind === 'subagents' && subRow.entries.map((e) => e.key)).toEqual(['n:s3', 'n:s4'])

    const mixedTurn: Item[] = [
      { kind: 'user', text: 'mixed run', messageId: 'u4', at: '2026-12-28T05:30:00Z' },
      tool('s5', 'sub_agent', 'completed', 'Local Scan'),
      {
        kind: 'tool',
        callId: 'o3',
        name: 'aries_orch',
        status: 'completed',
        summary: 'delegate',
        detailType: 'unknown',
        detail: {
          orch: {
            actions: ['delegate'],
            primaryAction: 'delegate',
            docked: true,
            isEvidence: true,
            isSettle: false,
            isError: false,
            peer: false,
            workerId: 'w2',
            provider: 'codex',
          },
        },
      },
      {
        kind: 'user',
        text: 'delivered',
        source: 'orchestration',
        orchestration: {
          workers: [{ workerId: 'w2', label: 'Codex Review', provider: 'codex', status: 'completed' }],
        },
      },
      { kind: 'assistant', text: 'Both native and delegated finished.', at: '2026-12-28T05:31:00Z' },
    ]
    const mixedEntries = [
      mkEntry('w:w2', { childId: 'w2', seq: 1, title: 'Codex Review' }),
      mkEntry('n:s5', { kind: 'native', childId: 's5', seq: 2, origin: 'native', title: 'Local Scan' }),
    ]
    const mixedSnapshot = mkTurnSnapshot({
      'u:u4': { turnKey: 'u:u4', startSeq: 1, endSeq: 5, hasRunningTool: false, entries: mixedEntries },
    })
    const settledMixed = foldAs(mixedTurn, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: mixedSnapshot,
    })
    expect(settledMixed.map((r) => r.kind)).toEqual(['time', 'item', 'item', 'subagents'])
    const mixedRow = settledMixed.find((r) => r.kind === 'subagents')
    expect(mixedRow?.kind === 'subagents' && mixedRow.entries).toEqual(mixedEntries)

    const runningGroupSnapshot = mkTurnSnapshot({
      'u:u4': { turnKey: 'u:u4', startSeq: 1, endSeq: 5, hasRunningTool: true, entries: mixedEntries },
    })
    const suppressedByRunningTool = foldAs(mixedTurn, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: runningGroupSnapshot,
    })
    expect(suppressedByRunningTool.some((r) => r.kind === 'subagents')).toBe(false)

    const failedOrchTurn: Item[] = [
      { kind: 'user', text: 'delegate bad', messageId: 'u5', at: '2026-12-28T05:40:00Z' },
      {
        kind: 'tool',
        callId: 'o-fail',
        name: 'aries_orch',
        status: 'failed',
        summary: 'delegate failed',
        detailType: 'unknown',
        detail: {
          orch: {
            actions: ['delegate'],
            primaryAction: 'delegate',
            docked: true,
            isEvidence: true,
            isSettle: false,
            isError: false,
            peer: false,
            provider: 'codex',
          },
        },
      },
      { kind: 'assistant', text: 'Delegation failed.', at: '2026-12-28T05:41:00Z' },
    ]
    const failedRows = foldAs(failedOrchTurn, false, {}, 'quiet', { dockedSubagents: true })
    expect(failedRows.some((r) => r.kind === 'item' && r.index === 1)).toBe(true)

    const recoveryOnlyTurn: Item[] = [
      { kind: 'user', text: 'run safe', messageId: 'u6', at: '2026-12-28T05:45:00Z' },
      {
        kind: 'user',
        text: 'Policy denied command, retry read-only.',
        source: 'orchestration',
        orchestration: { kind: 'execution_recovery', workers: [] },
      },
      { kind: 'assistant', text: 'Retried safely.', at: '2026-12-28T05:46:00Z' },
    ]
    const recoveryRows = foldAs(recoveryOnlyTurn, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: mkTurnSnapshot({}),
    })
    expect(recoveryRows.some((r) => r.kind === 'subagents')).toBe(false)
    expect(recoveryRows.some((r) => r.kind === 'item' && r.index === 1)).toBe(false)
    const undockedRecoveryRows = foldAs(recoveryOnlyTurn, false, {}, 'quiet')
    expect(undockedRecoveryRows.some((r) => r.kind === 'item' && r.index === 1)).toBe(false)
  })
})
