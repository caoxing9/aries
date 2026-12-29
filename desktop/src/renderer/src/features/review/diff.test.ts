import { describe, expect, it } from 'vitest'
import type { LineComment } from '@aries/core/diffRows'
import type { Workspace } from '@aries/core/model'
import { useApp } from '@/store/app'
import { indexCommentsByAnchor, splitMarkedTokens } from './DiffView'
import { TokenLruCache } from './highlight'
import { type Changes, pruneReviewChanges, useReview, watchChanges } from './store'

describe('diff view indexing and cache eviction', () => {
  it('splits syntax tokens across sorted word-diff marks with a single pointer pass', () => {
    const pieces = [
      { content: 'const ', style: { color: 'purple' } },
      { content: 'host = ', style: { color: 'black' } },
      { content: "'127.0.0.1'", style: { color: 'green' } },
    ]
    const segs = splitMarkedTokens(pieces, [[14, 23]])
    expect(segs.map((s) => [s.text, s.marked])).toEqual([
      ['const ', false],
      ['host = ', false],
      ["'", false],
      ['127.0.0.1', true],
      ["'", false],
    ])
  })

  it('indexes comments by side:end for O(1) row lookups', () => {
    const comments: LineComment[] = [
      { id: 'c1', path: 'a.ts', side: 'new', start: 10, end: 12, text: 'first' },
      { id: 'c2', path: 'a.ts', side: 'new', start: 12, end: 12, text: 'second' },
      { id: 'c3', path: 'a.ts', side: 'old', start: 5, end: 5, text: 'old' },
    ]
    const map = indexCommentsByAnchor(comments)
    expect(map.get('new:12')?.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(map.get('old:5')?.map((c) => c.id)).toEqual(['c3'])
    expect(map.get('new:1')).toBeUndefined()
  })

  it('evicts least-recently-used diff token entries when line budget is exceeded', () => {
    const lru = new TokenLruCache(100, 10)
    const p1 = Promise.resolve(new Map())
    const p2 = Promise.resolve(new Map())
    const p3 = Promise.resolve(new Map())
    lru.set('f1', p1, 45)
    lru.set('f2', p2, 45)
    expect(lru.get('f1')).toBe(p1)
    lru.set('f3', p3, 45)
    expect(lru.size).toBe(2)
    expect(lru.lines).toBe(90)
    expect(lru.get('f2')).toBeUndefined()
    expect(lru.get('f1')).toBe(p1)
    expect(lru.get('f3')).toBe(p3)
  })

  it('prunes review changes to cap while preserving active watched cwd', () => {
    const mk = (): Changes => ({ loaded: true, files: [], tooLarge: false })
    const all: Record<string, Changes> = {
      '/w0': mk(),
      '/w1': mk(),
      '/w2': mk(),
      '/w3': mk(),
    }
    const pruned = pruneReviewChanges(all, '/w0', 2)
    expect(Object.keys(pruned)).toEqual(['/w0', '/w3'])
  })

  it('prunes changes, git status, and PR cache when a workspace is removed while protecting watched cwds', () => {
    const mkWorkspace = (id: string, directory: string): Workspace => ({
      id,
      projectId: 'p1',
      projectName: 'proj',
      projectRoot: directory,
      name: id,
      kind: 'git',
      status: '',
      directory,
      additions: 0,
      deletions: 0,
      activityAt: '2026-12-01T00:00:00Z',
      pinned: false,
      archiving: false,
      labels: [],
      scripts: [],
    })
    const emptyChanges: Changes = { loaded: true, files: [], tooLarge: false }
    const status = { isGit: true, dirty: false, ahead: 0, behind: 0, tracking: true, hasRemote: true }
    useApp.setState({
      workspaces: {
        gone: mkWorkspace('gone', '/tmp/gone'),
        watched: mkWorkspace('watched', '/tmp/watched'),
      },
    })
    const stop = watchChanges('/tmp/watched')
    useReview.setState({
      changes: { '/tmp/gone': emptyChanges, '/tmp/watched': emptyChanges },
      status: { '/tmp/gone': status, '/tmp/watched': status },
      prs: { '/tmp/gone': null, '/tmp/watched': null },
    })
    try {
      useApp.setState({ workspaces: {} })
      expect(useReview.getState().changes['/tmp/gone']).toBeUndefined()
      expect(useReview.getState().status['/tmp/gone']).toBeUndefined()
      expect(useReview.getState().prs['/tmp/gone']).toBeUndefined()
      expect(useReview.getState().changes['/tmp/watched']).toBeDefined()
      expect(useReview.getState().status['/tmp/watched']).toBeDefined()
      expect(useReview.getState().prs['/tmp/watched']).toBeDefined()
    } finally {
      stop()
      useReview.setState({ changes: {}, status: {}, prs: {} })
    }
  })
})
