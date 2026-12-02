import { describe, expect, it } from 'vitest'
import type { Item } from './timeline'
import { changes, commandShown, describe as describeSummary, foldAs, made, rowKey, rowOf, shortPath, summarize, turnMade, workChanges } from './fold'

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
const keys = (items: Item[], running: boolean, choice: Record<string, boolean> = {}, display: 'quiet' | 'stream' = 'stream') =>
  foldAs(items, running, choice, display).map(rowKey)
const edit = (id: string, path: string, diff: string) => tool(id, 'edit', 'completed', path, { filePath: path, unifiedDiff: diff })
const wrote = (id: string, path: string) => tool(id, 'write', 'completed', path, { filePath: path, content: 'x' })

describe('fold', () => {
  it('folds three calls in a row into one line, not two', () => {
    const three = [tool('a', 'shell', 'completed', 'ls'), tool('b', 'read', 'completed', 'a'), tool('c', 'shell', 'completed', 'pwd'), said('done')]
    // While the turn goes on (done, the turn is one line).
    const rows = foldAs(three, true, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['g:a', '3'])
    expect(rows[0]).toMatchObject({ kind: 'group', group: { start: 0, end: 3, open: false } })
  })

  it('shows a call still going under its line', () => {
    const items = [tool('a', 'shell', 'completed', 'ls'), tool('b', 'shell', 'completed', 'ls'), tool('c', 'shell', 'running', 'ls')]
    const rows = foldAs(items, true, {}, 'stream')
    expect(rows.map(rowKey)).toEqual(['g:a', '2'])
    expect(rows[1]).toMatchObject({ kind: 'item', grouped: true })
    expect(keys(items, true, { a: true })).toEqual(['g:a', '0', '1', '2'])
  })

  it('makes a done turn one line, its reply and its changes', () => {
    const items = [asked('fix it'), said('Let me look.'), tool('a', 'read', 'completed', 'src/a.rs'), { kind: 'reasoning', text: 'hm' } as Item, edit('b', 'src/a.rs', '@@\n-old\n+new\n+more'), said('Fixed.')]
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

  it('keeps an error of a quiet turn in sight, and thinking alone out of it', () => {
    const failed = [asked('go'), tool('a', 'shell', 'completed', 'ls'), { kind: 'error', message: 'boom' } as Item]
    expect(keys(failed, false, {}, 'quiet')).toEqual(['0', 'g:a', '2'])
    const thought = [asked('hi'), { kind: 'reasoning', text: 'hm' } as Item, said('Hello')]
    expect(keys(thought, false, {}, 'quiet')).toEqual(['0', '2'])
  })

  it('keeps a turn that broke open, to show where it ended', () => {
    const items = [asked('go'), tool('a', 'shell', 'canceled', 'ls')]
    expect(keys(items, false)).toEqual(['0', '1'])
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

  it('lists a made file once when the call names it in full and the reply by its name', () => {
    const items = [asked('write the report'), wrote('a', '/w/report.html'), said('Done: `report.html`.')]
    expect(made(items)).toEqual(['/w/report.html', 'report.html'])
    expect(turnMade(items, 0, items.length, '/w')).toEqual(['/w/report.html'])
  })

  it('counts by kind, files once, and says it as a sentence', () => {
    const run = [tool('a', 'shell', 'completed', 'ls'), tool('b', 'shell', 'failed', 'x'), edit('c', 'a.rs', '+a'), edit('d', 'a.rs', '+b'), tool('e', 'read', 'completed', 'b.rs')]
    const s = summarize(run)
    expect([s.commands, s.edited, s.read, s.failed]).toEqual([2, 1, 1, 1])
    expect(describeSummary(s)).toBe('Ran 2 commands, edited 1 file, read 1 file')
    expect(changes(run)).toEqual([{ path: 'a.rs', added: 2, removed: 0 }])
  })

  it('shortens commands and paths for a line', () => {
    expect(commandShown('cd /a/b && cd c && cargo test\nmore')).toBe('cargo test')
    expect(shortPath('/Users/me/proj/src/a.rs')).toBe('src/a.rs')
    expect(shortPath('not a path')).toBe('not a path')
  })
})
