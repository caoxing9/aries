import { describe, expect, it } from 'vitest'
import { type Item, parseOrchestrationDelivery } from './timeline'
import {
  artifacts,
  changes,
  clearLiveTurnStart,
  commandShown,
  describe as describeSummary,
  foldAs,
  formatTurnMeta,
  isTrivialTurn,
  lastTurnStart,
  linesOf,
  liveTurnKey,
  made,
  resolveLiveTurnStart,
  turns,
  summarizeOrchRun,
  rowKey,
  rowOf,
  shortPath,
  summarize,
  turnArtifacts,
  turnHumanStartedAt,
  turnMade,
  turnStartedAt,
  turnStats,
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
    // While the turn goes on (done, the turn is one line).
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
    // Quiet: its words in full, the steps between them one line (the thinking in it).
    expect(keys(items, false, {}, 'quiet')).toEqual(['0', '1', 'g:a', '5', 'c:w:a'])
    expect(keys(items, false, { a: true }, 'quiet')).toEqual(['0', '1', 'g:a', '2', '3', '4', '5', 'c:w:a'])
    const rows = foldAs(items, false, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['0', 'w:a', '5', 'c:w:a'])
    expect(rows[2]).toMatchObject({ kind: 'item', index: 5, turnEnd: true })
    expect(keys(items, false, { 'w:a': true })).toEqual(['0', 'w:a', '1', '2', '3', '4', '5', 'c:w:a'])
    expect(rowOf(rows, 2)).toBe(1)
  })

  it('shows a live turn step by step, or quietly its words and a line for each run of steps', () => {
    const items = [asked('go'), said('Looking'), tool('a', 'shell', 'running', 'ls')]
    expect(keys(items, true)).toEqual(['0', '1', '2'])
    expect(keys(items, true, {}, 'quiet')).toEqual(['0', '1', 'g:a'])
    items.push(said('Now the tests'), tool('b', 'shell', 'running', 'cargo test'))
    expect(keys(items, true, {}, 'quiet')).toEqual(['0', '1', 'g:a', '3', 'g:b'])
    // Opened while it works.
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

  it('excludes canceled edits and diffs legacy full-file oldString/newString accurately', () => {
    const base = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`)
    const next = base.slice()
    next[250] = 'line 251 changed'
    next.splice(251, 0, 'new line')
    const legacyEdit = tool('e1', 'edit', 'completed', '/w/big.ts', {
      filePath: '/w/big.ts',
      oldString: `${base.join('\n')}\n`,
      newString: `${next.join('\n')}\n`,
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

    expect(linesOf(legacyEdit as Extract<Item, { kind: 'tool' }>)).toEqual([2, 1])
    expect(linesOf(writeWithTrailingNewline as Extract<Item, { kind: 'tool' }>)).toEqual([2, 0])
    expect(changes([legacyEdit, canceledEdit, writeWithTrailingNewline])).toEqual([
      { path: '/w/big.ts', added: 2, removed: 1 },
      { path: '/w/new.ts', added: 2, removed: 0 },
    ])
    const [, added, removed] = workSummary([legacyEdit, canceledEdit, writeWithTrailingNewline], 0, 3)
    expect([added, removed]).toEqual([4, 1])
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
      // 3 minutes after r1 -> close interval, no divider
      { kind: 'user', text: 'second', messageId: 'm2', at: at(2026, 12, 1, 16, 34, 0) },
      { kind: 'assistant', text: 'r2', at: at(2026, 12, 1, 16, 34, 15) },
      // 6 minutes after r2 -> show divider
      { kind: 'user', text: 'third', messageId: 'm3', at: at(2026, 12, 1, 16, 40, 15) },
      { kind: 'assistant', text: 'r3', at: at(2026, 12, 1, 23, 59, 0) },
      // Only 2 minutes after r3, but next calendar day -> show divider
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
    const tShort = '2026-12-01T08:30:02.000Z' // 2s (trivial plain reply)
    const t1 = '2026-12-01T09:16:11.000Z' // 46m 11s = 2771s

    // 1. Quiet pure reply with thinking -> pure thought disclosure row above reply (no clock/took), turnMeta on reply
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
    expect(rowOf(closed, 1)).toBe(2)

    const opened = foldAs(thoughtTurn, false, { 'th:m1': true }, 'quiet')
    expect(opened.map((r) => r.kind)).toEqual(['time', 'item', 'thought', 'item', 'item'])
    expect(opened[3]).toMatchObject({ kind: 'item', index: 1, grouped: true })

    // While live -> thought row has live: true (shows "Thinking…" without a clock; LiveRow owns the clock on bottom)
    const liveThought = foldAs(thoughtTurn, true, {}, 'quiet')
    expect(liveThought.map((r) => r.kind)).toEqual(['time', 'item', 'thought', 'item'])
    expect(liveThought[2]).toMatchObject({ kind: 'thought', id: 'th:m1', live: true })
    const thinking = foldAs(thoughtTurn.slice(0, 2), true, {}, 'quiet')
    expect(thinking.map((r) => r.kind)).toEqual(['time', 'item', 'thought'])

    // Words before the thinking stay above its disclosure line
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

    // 2. Pure plain-text short reply -> marked trivial (<5s, no work), no thought row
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

    // 3. Single tool group in quiet & stream modes -> GroupLine / WorkLine never carry took; turnMeta is unified on reply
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

    // 4. Top placements (top-left / top-right) -> single top turn-meta row owns clock; reply has no duplicate turnMeta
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

    // 5. Off placement -> no top row, turnMeta still attaches to final reply for hover-only trace access
    const offDone = foldAs(singleGroup, false, {}, 'quiet', { turnDuration: 'off' })
    expect(offDone.map((r) => r.kind)).toEqual(['time', 'item', 'group', 'item'])
    expect(offDone[3]).toMatchObject({ kind: 'item', turnMeta: { steps: 1, hasWork: true } })

    // 6. Settled tool-only turn with no final assistant reply -> standalone bottom turn-meta fallback
    const toolOnly: Item[] = [
      { kind: 'user', text: 'run', messageId: 'm7', at: t0 },
      { ...(tool('c2', 'shell', 'completed', 'ls') as Extract<Item, { kind: 'tool' }>), at: t1 },
    ]
    const toolOnlyBottom = foldAs(toolOnly, false, {}, 'quiet', { turnDuration: 'bottom-left' })
    expect(toolOnlyBottom.map((r) => r.kind)).toEqual(['time', 'item', 'group', 'turn-meta'])
    expect(toolOnlyBottom[3]).toMatchObject({ kind: 'turn-meta', position: 'bottom', meta: { took: 2771, steps: 1 } })

    // 7. Formatting helpers
    expect(formatTurnMeta({ took: 2771, steps: 1 }, true)).toBe('用时 46m 11s · 1 步')
    expect(turnStats(singleGroup, 2, true, true)).toBe('用时 46m 11s · 1 步')
    expect(turnStats(singleGroup, 2, true, false)).toBe('1 步')
    expect(turnStats(singleGroup, 2, false, true)).toBe('Took 46m 11s · 1 step')

    // 8. Top placements still emit a live header when pagination starts mid-turn (no human lead on page)
    const partialLive: Item[] = [
      { kind: 'reasoning', text: 'Deep analysis…' },
      { ...(tool('c-mid', 'read', 'running', 'a.ts') as Extract<Item, { kind: 'tool' }>), at: t1 },
    ]
    const topPartial = foldAs(partialLive, true, {}, 'quiet', { turnDuration: 'top-left' })
    expect(topPartial[0]).toMatchObject({ kind: 'time' })
    expect(topPartial[1]).toMatchObject({ kind: 'turn-meta', position: 'top', meta: { live: true, steps: 1 } })
    expect(turnStartedAt(partialLive, 0, partialLive.length)).toBe(Date.parse(t1))

    // 9. Settling grace period defers stream folding & cards without reverting TurnMeta back to live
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

    // 10. Reply-less turns never attach TurnMeta to an interim narration above a tool, and untimed completed tool-only turns still emit bottom fallback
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

    // 11. Untimed failed/canceled turns with recorded tool steps still expose bottom trace fallback (matching top)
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

    // 12. Live start anchor stays monotonic across streaming assistant.at deltas and placement switches,
    // and upgrades once the real human prompt timestamp loads.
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

    // 12s later, applyLive advances assistant.at -> start anchor MUST NOT jump forward!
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

    // Once the human prompt timestamp becomes available, it takes precedence.
    const humanAt = Date.parse('2026-12-08T01:59:55Z')
    expect(resolveLiveTurnStart('agent-mono', key1, humanAt, startMs + 12_000, startMs + 12_000)).toBe(humanAt)

    // 13. Two consecutive mid-turn paginated runs of one agent (08:00 and 12:00, both opening prompts off-page)
    // must NEVER inherit the earlier run's timestamp: cleared on completion AND isolated by runHint / callId.
    const run1At = Date.parse('2026-12-08T08:00:00Z')
    const run2At = Date.parse('2026-12-08T12:00:00Z')
    const offPageRun1: Item[] = [{ kind: 'reasoning', text: 'Morning work…' }]
    const offPageRun2: Item[] = [{ kind: 'reasoning', text: 'Noon work…' }]

    // Case A: same agent completes run 1 -> clearLiveTurnStart resets fallback even with no runHint.
    expect(resolveLiveTurnStart('agent-repeat', liveTurnKey(offPageRun1, 0), undefined, undefined, run1At)).toBe(run1At)
    clearLiveTurnStart('agent-repeat')
    expect(resolveLiveTurnStart('agent-repeat', liveTurnKey(offPageRun2, 0), undefined, undefined, run2At)).toBe(run2At)
    clearLiveTurnStart('agent-repeat')

    // Case B: user navigated away before run 1 finished (no clearLiveTurnStart) -> distinct runHint isolates run 2.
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

    // 14. Sliding-window tail poll (both when the opening prompt itself rolls off the 300-item window
    // and on subsequent tool-to-tool shifts) stays monotonic without jumping backward (16s -> 18s -> 20s).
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

    // Opening prompt pushed off the 300-item window: elapsed advances 16s -> 18s (never drops to 6s/8s).
    const s1 = resolveLiveTurnStart(
      'parent-1:sub-1',
      liveTurnKey(pagePromptEvicted, lastTurnStart(pagePromptEvicted)),
      turnHumanStartedAt(pagePromptEvicted, 0),
      turnStartedAt(pagePromptEvicted, 0, pagePromptEvicted.length),
      now18,
    )
    expect(s1).toBe(promptAt)
    expect(Math.floor((now18 - s1) / 1000)).toBe(18)

    // Next poll drops call-1 as well: elapsed advances 18s -> 20s.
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
    // Turn 1's tools c1..c3 stay merged in ONE group because the docked incomplete todo between them is omitted.
    const turn1Groups = quietDocked.filter((r) => r.kind === 'group')
    expect(turn1Groups).toHaveLength(1)
    // Only Turn 2's completed milestone todo (index 7) appears inline.
    const todoRows = quietDocked.filter((r) => r.kind === 'item' && items[r.index]?.kind === 'todo')
    expect(todoRows.map((r) => (r.kind === 'item' ? r.index : -1))).toEqual([7])

    // Stream mode with dockedTodos also merges c1..c3 into a single group when live.
    const streamLive = foldAs(items.slice(0, 5), true, {}, 'stream', { dockedTodos: true })
    expect(streamLive.filter((r) => r.kind === 'group')).toHaveLength(1)
    expect(streamLive.some((r) => r.kind === 'item' && items[r.index]?.kind === 'todo')).toBe(false)
  })

  it('folds multi-wave orchestration callbacks and interim narrations into one human turn', () => {
    const items: Item[] = [
      { kind: 'user', messageId: 'm-human', text: 'Run stage 1 and stage 2 in parallel, review, and merge.' },
      tool('d1', 'shell', 'completed', 'aries delegate'),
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
    expect(settled.map((r) => r.kind)).toEqual(['item', 'orch', 'item'])
    const orch = settled[1]
    expect(orch.kind === 'orch' && orch.open).toBe(false)
    expect(orch.kind === 'orch' && orch.workerCount).toBe(3)
    expect(orch.kind === 'orch' && orch.problemCount).toBe(1)
    expect(settled[2]).toMatchObject({ kind: 'item', index: 6, turnEnd: true })

    const expanded = foldAs(items, false, { [orch.kind === 'orch' ? orch.id : '']: true }, 'quiet')
    expect(expanded.some((r) => r.kind === 'item' && r.index === 3 && r.orchNested === true)).toBe(true)
    expect(expanded.some((r) => r.kind === 'item' && r.index === 5 && r.orchNested === true)).toBe(true)
    // Final reply outside the orchestration trace is never nested.
    expect(expanded[expanded.length - 1]).toMatchObject({ kind: 'item', index: 6, turnEnd: true })
    expect((expanded[expanded.length - 1] as { orchNested?: boolean }).orchNested).toBeUndefined()

    // Jump-rail turns() skips orchestration callbacks and previews the final reply.
    const rail = turns(items, (s) => s.split('\n')[0])
    expect(rail).toHaveLength(1)
    expect(rail[0]?.reply).toContain('All two stages merged into main cleanly.')

    const live = foldAs(items.slice(0, 6), true, {}, 'quiet')
    const liveOrch = live.find((r) => r.kind === 'orch')
    expect(liveOrch && liveOrch.kind === 'orch' && liveOrch.open).toBe(true)

    const summary = summarizeOrchRun(items, 1, 6)
    expect(summary.workers).toHaveLength(3)
    expect(summary.interruptedCount).toBe(1)
    expect(summary.unrecoveredInterruptedCount).toBe(1)
    expect(summary.recoveredInterruptedCount).toBe(0)
    expect(summary.phases[0]?.label).toBe('Stage2')

    // Once a subsequent reviewer in the same phase/role completes, interruption is marked recovered.
    const withRetry: Item[] = [
      ...items.slice(0, 6),
      {
        kind: 'user',
        messageId: 'm-orch-3',
        source: 'orchestration',
        text: 'Worker result: Stage 2 Review retry (codex, completed)',
        orchestration: {
          workers: [
            {
              workerId: 'w2r-retry',
              label: 'Stage 2 Review retry',
              provider: 'codex',
              role: 'reviewer',
              status: 'completed',
            },
          ],
        },
      },
      items[6],
    ]
    const recoveredSummary = summarizeOrchRun(withRetry, 1, 7)
    expect(recoveredSummary.interruptedCount).toBe(1)
    expect(recoveredSummary.recoveredInterruptedCount).toBe(1)
    expect(recoveredSummary.unrecoveredInterruptedCount).toBe(0)
    expect(recoveredSummary.problemCount).toBe(0)

    // An unrelated reviewer in the same phase/role must NOT mask an interrupted reviewer.
    const unrelatedCompletion: Item[] = [
      ...items.slice(0, 6),
      {
        kind: 'user',
        messageId: 'm-orch-unrelated',
        source: 'orchestration',
        text: 'Worker result: Performance Audit (codex, completed)',
        orchestration: {
          workers: [
            {
              workerId: 'w-perf',
              label: 'Performance Audit',
              provider: 'codex',
              role: 'reviewer',
              status: 'completed',
            },
          ],
        },
      },
      items[6],
    ]
    const stillBroken = summarizeOrchRun(unrelatedCompletion, 1, 7)
    expect(stillBroken.interruptedCount).toBe(1)
    expect(stillBroken.recoveredInterruptedCount).toBe(0)
    expect(stillBroken.unrecoveredInterruptedCount).toBe(1)
    expect(stillBroken.problemCount).toBe(1)
  })

  it('parses legacy orchestration delivery strings without losing parenthesized labels or leaking gateway prefixes', () => {
    const single = parseOrchestrationDelivery({
      text: 'Worker result: Stage 2 Review (B3 WorkingMark + B1.1 DiffView) (parker, completed)',
    })
    expect(single).toEqual([
      {
        workerId: '',
        label: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
        provider: 'parker',
        status: 'completed',
      },
    ])

    const batch = parseOrchestrationDelivery({
      text: 'Coalesced results from 2 workers\n- Stage 1A: foldAs (codex/teable-ai-gateway/gpt-6.2-astra) · completed\n- Stage 1B: Mobile (antigravity/claude-opus-5-5) · interrupted',
    })
    expect(batch).toEqual([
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
      text: 'Worker result: Reviewer (codex, completed)',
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
    // user, thought (preserving reasoning before sub_agent), sub_agent, workflow, shell group, assistant
    expect(folded.map((r) => r.kind)).toEqual(['item', 'thought', 'item', 'item', 'group', 'item'])
    expect(folded[2]).toMatchObject({ kind: 'item', index: 2, grouped: false })
    expect(folded[3]).toMatchObject({ kind: 'item', index: 3, grouped: false })
  })

  it('bounds turns() preview work on huge replies without splitting surrogate pairs', () => {
    const emojiReply = `### ${'🚀'.repeat(250)}${'x'.repeat(60_000)}`
    const out = turns([asked('launch'), said(emojiReply)], (s) => s)
    expect(out).toHaveLength(1)
    expect(Array.from(out[0].reply).length).toBeLessThanOrEqual(220)
    // Verify no lone surrogate code units were introduced.
    expect(out[0].reply).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(out[0].reply.startsWith('🚀🚀🚀')).toBe(true)
  })
})
