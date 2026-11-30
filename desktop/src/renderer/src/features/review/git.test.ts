import { describe, expect, it } from 'vitest'
import { branchChoices, checksSummary, commitsOf, gitStatusOf, numstatOf, prIsOpen, prTone, pullRequestOf, scriptsOf } from './git'

describe('gitStatusOf', () => {
  it('reads the service status', () => {
    const s = gitStatusOf({ isGit: true, currentBranch: 'feat', isDirty: true, hasRemote: true, baseRef: 'origin/main', aheadOfOrigin: 2, behindOfOrigin: 0 })
    expect(s).toEqual({ isGit: true, branch: 'feat', dirty: true, baseRef: 'origin/main', ahead: 2, behind: 0, tracking: true, hasRemote: true })
  })
  it('knows a branch with no upstream', () => {
    const s = gitStatusOf({ isGit: true, currentBranch: 'main', isDirty: false, hasRemote: false })
    expect(s.tracking).toBe(false)
    expect(s.ahead).toBe(0)
  })
  it('reads the nested ahead / behind', () => {
    expect(gitStatusOf({ isGit: true, aheadBehind: { ahead: 1, behind: 4 } })).toMatchObject({ ahead: 1, behind: 4, tracking: true })
  })
})

describe('pullRequestOf', () => {
  it('is null without one', () => {
    expect(pullRequestOf({ status: null })).toBeNull()
    expect(pullRequestOf({})).toBeNull()
  })
  it('reads gh pr view, with checks from either shape', () => {
    const pr = pullRequestOf({
      status: {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        title: 'Add it',
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat',
        mergeable: 'MERGEABLE',
        reviewDecision: '',
        statusCheckRollup: [
          { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'lint', status: 'IN_PROGRESS', conclusion: '' },
          { context: 'ci/legacy', state: 'FAILURE' },
        ],
      },
    })!
    expect(pr.number).toBe(7)
    expect(pr.review).toBeUndefined()
    expect(prTone(pr)).toBe('open')
    expect(prIsOpen(pr)).toBe(true)
    expect(pr.checks.map((c) => c.status)).toEqual(['success', 'in_progress', 'failure'])
    expect(checksSummary(pr.checks)).toEqual({ tone: 'fail', passed: 1, failed: 1, pending: 1 })
  })
  it('knows merged and draft', () => {
    expect(prTone(pullRequestOf({ status: { state: 'MERGED' } })!)).toBe('merged')
    expect(prIsOpen(pullRequestOf({ status: { state: 'MERGED' } }))).toBe(false)
    expect(prTone(pullRequestOf({ status: { state: 'OPEN', isDraft: true } })!)).toBe('draft')
    expect(checksSummary([])).toBeNull()
  })
})

describe('commits', () => {
  it('reads the list', () => {
    const [c] = commitsOf({ commits: [{ sha: 'abcdef1234', shortSha: 'abcdef1', subject: 's', authorName: 'me', authorDate: '2026-01-01T00:00:00Z' }, {}] })
    expect(c).toMatchObject({ sha: 'abcdef1234', short: 'abcdef1', subject: 's', author: 'me', files: undefined })
  })
  it('reads numstat with binary files and tabs in names', () => {
    expect(numstatOf('3\t1\tsrc/a.ts\0-\t-\timg.png\0' + '0\t2\ta\tb.txt\0')).toEqual([
      { path: 'src/a.ts', additions: 3, deletions: 1, binary: false },
      { path: 'img.png', additions: 0, deletions: 0, binary: true },
      { path: 'a\tb.txt', additions: 0, deletions: 2, binary: false },
    ])
  })
})

describe('branchChoices', () => {
  it('offers local branches and remote ones with no local twin', () => {
    expect(branchChoices(['main', 'feat', 'origin', 'origin/HEAD', 'origin/main', 'origin/other'])).toEqual(['main', 'feat', 'origin/other'])
  })
})

describe('scriptsOf', () => {
  it('reads scripts and services from a workspace record', () => {
    expect(
      scriptsOf({
        scripts: [
          { scriptName: 'web', type: 'service', lifecycle: 'running', health: 'healthy', port: 3000 },
          { scriptName: 'test', type: 'script', lifecycle: 'stopped' },
          { nope: true },
        ],
      }),
    ).toEqual([
      { name: 'web', service: true, running: true, healthy: true, url: 'http://localhost:3000' },
      { name: 'test', service: false, running: false, healthy: undefined, url: undefined },
    ])
    expect(scriptsOf({})).toEqual([])
  })
})
