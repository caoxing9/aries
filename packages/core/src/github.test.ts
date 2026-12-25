import { describe, expect, it } from 'vitest'
import {
  isBarePullRequestLink,
  parsePullRequestUrl,
  shortPullRequestLabel,
  splitBarePullRequestLink,
  splitPullRequestLinks,
  validGithubRepo,
} from './github'

describe('github pull request links', () => {
  it('validates owner/repo names', () => {
    expect(validGithubRepo('caoxing9/aries')).toBe(true)
    expect(validGithubRepo('org.name/repo_1-2')).toBe(true)
    expect(validGithubRepo('only-one')).toBe(false)
    expect(validGithubRepo('a/b/c')).toBe(false)
    expect(validGithubRepo('../aries')).toBe(false)
    expect(validGithubRepo('a/..')).toBe(false)
    expect(validGithubRepo('a/bad space')).toBe(false)
  })

  it('parses standard, subpage, query, and anchored PR URLs', () => {
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://github.com/caoxing9/aries/pull/198',
    })
    expect(parsePullRequestUrl('https://www.github.com/caoxing9/aries/pull/198/')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://www.github.com/caoxing9/aries/pull/198/',
    })
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/files?w=1#diff-abc')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'code',
      url: 'https://github.com/caoxing9/aries/pull/198/files?w=1#diff-abc',
    })
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/changes')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'code',
      url: 'https://github.com/caoxing9/aries/pull/198/changes',
    })
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/checks?check_run_id=42')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      tab: 'checks',
      url: 'https://github.com/caoxing9/aries/pull/198/checks?check_run_id=42',
    })
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/commits')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://github.com/caoxing9/aries/pull/198/commits',
    })
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198#issuecomment-999')).toEqual({
      repo: 'caoxing9/aries',
      number: 198,
      url: 'https://github.com/caoxing9/aries/pull/198#issuecomment-999',
    })
  })

  it('ignores non-PR and invalid URLs', () => {
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/issues/198')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pulls')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/new/feat')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/0')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/commits/deadbeef')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries/pull/198/unknown')).toBeNull()
    expect(parsePullRequestUrl('https://ghe.example.com/org/repo/pull/12')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/caoxing9/aries')).toBeNull()
    expect(parsePullRequestUrl('not a url')).toBeNull()
  })

  it('formats short labels and detects bare links', () => {
    expect(shortPullRequestLabel('caoxing9/aries', 198)).toBe('aries#198')
    expect(
      isBarePullRequestLink(
        'https://github.com/caoxing9/aries/pull/198',
        'https://github.com/caoxing9/aries/pull/198/',
      ),
    ).toBe(true)
    expect(
      isBarePullRequestLink('github.com/caoxing9/aries/pull/198', 'https://github.com/caoxing9/aries/pull/198'),
    ).toBe(true)
    expect(isBarePullRequestLink('PR #198', 'https://github.com/caoxing9/aries/pull/198')).toBe(false)
  })

  it('separates text that a Markdown autolink parser absorbed after a bare PR URL', () => {
    expect(
      splitBarePullRequestLink(
        'https://github.com/caoxing9/aries/pull/570（已',
        'https://github.com/caoxing9/aries/pull/570（已',
      ),
    ).toEqual({
      pr: { repo: 'caoxing9/aries', number: 570, url: 'https://github.com/caoxing9/aries/pull/570' },
      trailing: '（已',
    })
    expect(
      splitBarePullRequestLink(
        '完成 [PR](https://github.com/caoxing9/aries/pull/570)',
        'https://github.com/caoxing9/aries/pull/570',
      ),
    ).toBeNull()
  })

  it('splits PR links out of plain text while preserving punctuation', () => {
    expect(
      splitPullRequestLinks(
        'Look at (https://github.com/caoxing9/aries/pull/198), and https://github.com/a/b/pull/7/files。Not https://github.com/a/b/issues/2.',
      ),
    ).toEqual([
      { text: 'Look at (' },
      { pr: { repo: 'caoxing9/aries', number: 198, url: 'https://github.com/caoxing9/aries/pull/198' } },
      { text: '), and ' },
      { pr: { repo: 'a/b', number: 7, tab: 'code', url: 'https://github.com/a/b/pull/7/files' } },
      { text: '。Not https://github.com/a/b/issues/2.' },
    ])
    expect(splitPullRequestLinks('看看https://github.com/caoxing9/aries/pull/198帮我review')).toEqual([
      { text: '看看' },
      { pr: { repo: 'caoxing9/aries', number: 198, url: 'https://github.com/caoxing9/aries/pull/198' } },
      { text: '帮我review' },
    ])
    expect(splitPullRequestLinks('no links here')).toEqual([{ text: 'no links here' }])

    const t0 = Date.now()
    const longDots = `https://github.com/a/b/pull/1${'.'.repeat(30_000)}a`
    expect(splitPullRequestLinks(longDots)).toEqual([{ text: longDots }])
    const longParens = `https://github.com/a/b/pull/9${')'.repeat(30_000)}`
    expect(splitPullRequestLinks(longParens)[0]).toMatchObject({ pr: { repo: 'a/b', number: 9 } })
    expect(Date.now() - t0).toBeLessThan(100)
  })
})
