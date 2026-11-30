import { describe, expect, it } from 'vitest'
import { byRepository, type Detail, detailOf, fixPrompt, type InboxItem, noFilters, ofUrl, parsePatch, shows, statesOf } from './model'

const item = (repo: string, number: number, updatedAt: string, reviewRequested = false, extra: Partial<InboxItem> = {}): InboxItem => ({
  repo,
  number,
  title: '',
  url: '',
  draft: false,
  author: '',
  updatedAt,
  createdAt: '',
  state: 'open',
  labels: [],
  reviewRequested,
  ...extra,
})

describe('github model', () => {
  it('groups pull requests by repository, the projects here first', () => {
    const inbox = { items: [], local: { 'caoxing9/sophon': '/Users/me/sophon' } }
    const groups = byRepository(inbox, [
      item('teableio/teable-ee', 1, '2026-11-16T05:00:00Z'),
      item('caoxing9/sophon', 61, '2026-11-16T02:00:00Z'),
      item('teableio/teable-ee', 2, '2026-11-10T00:00:00Z', true),
      item('caoxing9/sophon', 63, '2026-11-16T04:00:00Z'),
    ])
    expect(groups.map(([r, g]) => [r, g.map((i) => i.number)])).toEqual([
      ['caoxing9/sophon', [63, 61]],
      // Asked to review first, though older.
      ['teableio/teable-ee', [2, 1]],
    ])
  })

  it('filters the inbox', () => {
    const f = noFilters()
    expect(statesOf(f)).toEqual(['open', 'merged', 'closed'])
    expect(statesOf({ ...f, status: [false, true, false, false] })).toEqual(['open'])
    const draft = item('a/b', 1, '', false, { draft: true, title: 'Rework' })
    expect(shows({ ...f, status: [true, false, false, false] }, draft)).toBe(false)
    expect(shows({ ...f, status: [false, true, false, false] }, draft)).toBe(true)
    expect(shows({ ...f, hidden: ['A/B'] }, draft)).toBe(false)
    expect(shows({ ...f, reviewOnly: true }, draft)).toBe(false)
    expect(shows({ ...f, time: 'day' }, draft, 2 * 86_400)).toBe(false)
    expect(shows({ ...f, query: 'rew' }, draft)).toBe(true)
    expect(shows({ ...f, query: '#1' }, draft)).toBe(true)
    expect(shows({ ...f, query: 'nope' }, draft)).toBe(false)
  })

  it('asks an agent to fix the failing checks on the branch', () => {
    const d: Detail = { ...detailOf({}), number: 61, title: 'copy', url: 'https://github.com/a/b/pull/61', head: 'feat/x' }
    const p = fixPrompt('a/b', d, [{ name: 'UI tests', workflow: 'CI', state: 'failed', url: 'https://ci/1' }])
    expect(p).toContain('a/b#61')
    expect(p).toContain('- CI / UI tests: https://ci/1')
    expect(p).toContain('branch feat/x')
    expect(ofUrl('https://github.com/caoxing9/sophon/pull/61')).toEqual({ repo: 'caoxing9/sophon', number: 61 })
    expect(ofUrl('https://github.com/caoxing9/sophon/issues/61')).toBeNull()
  })

  it('reads a patch into files', () => {
    const files = parsePatch(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1..2 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,3 +1,3 @@',
        ' a',
        '-b',
        '+c',
        ' d',
        'diff --git a/notes.md b/notes.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/notes.md',
        '@@ -0,0 +1,2 @@',
        '+# Notes',
        '+',
        'diff --git a/logo.png b/logo.png',
        'Binary files a/logo.png and b/logo.png differ',
        '',
      ].join('\n'),
    )
    expect(files.map((f) => [f.path, f.additions, f.deletions, f.isNew, f.status])).toEqual([
      ['src/app.ts', 1, 1, false, 'ok'],
      ['notes.md', 2, 0, true, 'ok'],
      ['logo.png', 0, 0, false, 'binary'],
    ])
    expect(files[0].hunks[0]).toMatchObject({ oldStart: 1, oldCount: 3, newStart: 1, newCount: 3 })
    expect(files[0].hunks[0].lines.map((l) => l.kind)).toEqual(['context', 'remove', 'add', 'context'])
  })
})
