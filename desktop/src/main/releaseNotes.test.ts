import { describe, expect, it } from 'vitest'
import { changesOf, compareVersions, releasesOfFeed } from './releaseNotes'

describe('release notes', () => {
  it('reads GitHub generated notes and our own lists, leaving out the version bump and new contributors', () => {
    const body = [
      "## What's Changed",
      '* fix(desktop): pinning & the title bar by @caoxing9 in https://github.com/caoxing9/aries/pull/178',
      '* chore(release): 0.2.107 by @github-actions[bot] in https://github.com/caoxing9/aries/pull/180',
      '- feat(ui): artifacts (#89)',
      '',
      '## New Contributors',
      '* @someone made their first contribution in https://github.com/caoxing9/aries/pull/1',
    ].join('\n')
    expect(changesOf(body)).toEqual([
      { title: 'fix(desktop): pinning & the title bar', pr: 178 },
      { title: 'feat(ui): artifacts', pr: 89 },
    ])
  })

  it('reads the releases of the Atom feed', () => {
    const entry = (v: string, li: string) =>
      `<entry><id>tag:github.com,2008:Repository/1/v${v}</id><updated>2026-12-01T07:41:06Z</updated><content type="html">&lt;ul&gt;\n&lt;li&gt;${li}&lt;/li&gt;\n&lt;/ul&gt;</content></entry>`
    const xml = `<feed>${entry('0.2.107', 'fix(desktop): a &amp;amp; b by &lt;a href=&quot;https://github.com/caoxing9&quot;&gt;@caoxing9&lt;/a&gt; in &lt;a href=&quot;https://github.com/caoxing9/aries/pull/178&quot;&gt;#178&lt;/a&gt;')}${entry('0.2.106', 'feat(desktop): Electron')}</feed>`
    expect(releasesOfFeed(xml)).toEqual([
      { version: '0.2.107', date: '2026-12-01T07:41:06Z', changes: [{ title: 'fix(desktop): a & b', pr: 178 }] },
      {
        version: '0.2.106',
        date: '2026-12-01T07:41:06Z',
        changes: [{ title: 'feat(desktop): Electron', pr: undefined }],
      },
    ])
  })

  it('orders versions by number', () => {
    expect(compareVersions('0.2.10', '0.2.9')).toBeGreaterThan(0)
    expect(compareVersions('0.2.9', '0.2.9')).toBe(0)
    expect(compareVersions('0.1.99', '0.2.0')).toBeLessThan(0)
  })
})
