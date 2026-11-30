import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: () => {} } }))

const { checkJson, checkOp, discussion, INBOX_MAX, INBOX_PAGE, repoOfRemote, validRepo } = await import('./github')

describe('github', () => {
  it('checks a request before gh sees it', () => {
    expect(checkOp({ op: 'view', repo: 'caoxing9/sophon', number: 61 })).toEqual({ op: 'view', repo: 'caoxing9/sophon', number: 61 })
    expect(typeof checkOp({ op: 'view', repo: '--help', number: 61 })).toBe('string')
    expect(typeof checkOp({ op: 'view', repo: 'a/b/c', number: 1 })).toBe('string')
    expect(typeof checkOp({ op: 'view', repo: 'a/b', number: 0 })).toBe('string')
    expect(typeof checkOp({ op: 'act', repo: 'a/b', number: 1, action: 'delete' })).toBe('string')
    expect(checkOp({ op: 'act', repo: 'a/b', number: 1, action: 'squash' })).toEqual({ op: 'act', repo: 'a/b', number: 1, action: 'squash' })
    expect(typeof checkOp({ op: 'inbox', state: 'deleted' })).toBe('string')
    expect(checkOp({ op: 'inbox' })).toEqual({ op: 'inbox', roots: [], state: 'open', limit: INBOX_PAGE })
    expect(checkOp({ op: 'inbox', limit: 100000 })).toMatchObject({ limit: INBOX_MAX })
    expect(typeof checkOp({ op: 'comment', repo: 'a/b', number: 1, body: '  ' })).toBe('string')
    expect(typeof checkOp({ op: 'repo_prs', cwd: '/a/../b' })).toBe('string')
    expect(typeof checkOp({ op: 'shell', cmd: 'rm' })).toBe('string')
    expect(validRepo('a/b')).toBe(true)
    expect(validRepo('../b')).toBe(false)
  })

  it('reads a remote as its repository', () => {
    expect(repoOfRemote('git@github.com:teableio/teable-ee.git')).toBe('teableio/teable-ee')
    expect(repoOfRemote('https://github.com/caoxing9/sophon')).toBe('caoxing9/sophon')
    expect(repoOfRemote('https://gitlab.com/a/b')).toBeUndefined()
  })

  it('reads checks as passed, failed, running or skipped', () => {
    const rows = [
      { name: 'Relay', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'u1' },
      { name: 'UI tests', status: 'COMPLETED', conclusion: 'FAILURE' },
      { name: 'Build', status: 'IN_PROGRESS', conclusion: '' },
      { context: 'vercel', state: 'ERROR', targetUrl: 'u4' },
      { name: 'Android', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ].map(checkJson)
    expect(rows.map((r) => r.state)).toEqual(['passed', 'failed', 'running', 'failed', 'skipped'])
    expect(rows[0]).toMatchObject({ workflow: 'CI', url: 'u1' })
    expect(rows[3]).toMatchObject({ name: 'vercel', url: 'u4' })
  })

  it('puts comments and the reviews that say something in order', () => {
    const list = discussion({
      comments: [{ author: { login: 'a' }, body: 'second', createdAt: '2026-01-02T00:00:00Z' }],
      reviews: [
        { author: { login: 'b' }, body: '', state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' },
        { author: { login: 'c' }, body: '', state: 'COMMENTED', submittedAt: '2026-01-03T00:00:00Z' },
      ],
    })
    expect(list.map((c) => c.author)).toEqual(['b', 'a'])
  })
})
