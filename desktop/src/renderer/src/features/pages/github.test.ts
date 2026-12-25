import { describe, expect, it } from 'vitest'
import { parsePatch } from '@aries/core/diffView'
import { byRepository, checksOf, fixPrompt, inboxOf } from '@aries/core/pr'

const item = (repo: string, number: number, updatedAt: string, reviewRequested: boolean) => ({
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
})

describe('pull requests', () => {
  it('group by repository, projects here first, asked to review first', () => {
    const groups = byRepository({ 'caoxing9/aries': '/Users/me/aries' }, [
      item('teableio/teable-ee', 1, '2026-11-16T05:00:00Z', false),
      item('caoxing9/aries', 61, '2026-11-16T02:00:00Z', false),
      item('teableio/teable-ee', 2, '2026-11-10T00:00:00Z', true),
      item('caoxing9/aries', 63, '2026-11-16T04:00:00Z', false),
    ])
    expect(groups.map(([r, g]) => [r, g.map((i) => i.number)])).toEqual([
      ['caoxing9/aries', [63, 61]],
      ['teableio/teable-ee', [2, 1]],
    ])
  })

  it('read the inbox and its checks', () => {
    const inbox = inboxOf({
      items: [{ repo: 'a/b', number: 3, title: 'T', reviewRequested: true, labels: ['x'] }, { repo: 'a/b' }],
      local: { 'a/b': '/p' },
    })
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]).toMatchObject({ repo: 'a/b', number: 3, reviewRequested: true, labels: ['x'] })
    expect(inbox.local).toEqual({ 'a/b': '/p' })
    expect(
      checksOf({
        checks: [
          { name: 'ci', state: 'failed' },
          { name: 'x', state: 'weird' },
        ],
      }).map((c) => c.state),
    ).toEqual(['failed', 'running'])
  })

  it('ask an agent to fix the failing checks on the branch', () => {
    const d = { number: 7, title: 'Fix', url: 'https://github.com/a/b/pull/7', head: 'feat/x' } as Parameters<
      typeof fixPrompt
    >[1]
    const p = fixPrompt('a/b', d, [{ name: 'test', workflow: 'CI', state: 'failed', url: 'https://u' }])
    expect(p).toContain('a/b#7 (Fix)')
    expect(p).toContain('- CI / test: https://u')
    expect(p).toContain('on the branch feat/x')
  })

  it('read a unified diff as files and hunks', () => {
    const files = parsePatch(
      [
        'diff --git a/x.ts b/x.ts',
        'index 1..2 100644',
        '--- a/x.ts',
        '+++ b/x.ts',
        '@@ -1,2 +1,2 @@',
        ' a',
        '-b',
        '+c',
        'diff --git a/n b/n',
        'new file mode 100644',
        '@@ -0,0 +1 @@',
        '+n',
      ].join('\n'),
    )
    expect(files.map((f) => [f.path, f.additions, f.deletions, f.isNew])).toEqual([
      ['x.ts', 1, 1, false],
      ['n', 1, 0, true],
    ])
    expect(files[0].hunks[0].lines.map((l) => l.kind)).toEqual(['context', 'remove', 'add'])
  })
})
