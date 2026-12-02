// What a release changed, from GitHub: the API's release bodies or the
// releases' Atom feed, as a list of changes for the update dialog.

import type { ReleaseNotes } from '../shared/bridge'

/** `1.2.10` against `1.2.9`: below 0, 0, above 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

/**
 * A release's changes from its body: GitHub's generated notes
 * (`* fix(x): … by @me in https://github.com/…/pull/12`) or a list of our
 * own (`- fix(x): … (#12)`). The version bump and the new-contributors
 * lines are not changes.
 */
export function changesOf(body: string): ReleaseNotes['changes'] {
  const changes: ReleaseNotes['changes'] = []
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*[*-]\s+(.+?)\s*$/.exec(line)
    if (!m) continue
    let title = m[1]
    if (title.startsWith('@') || /^chore\(release\)/i.test(title)) continue
    let pr: number | undefined
    const link = /\s+in\s+(?:https:\/\/github\.com\/\S+\/pull\/|#)(\d+)$/.exec(title)
    if (link) {
      pr = Number(link[1])
      title = title.slice(0, link.index)
    }
    title = title.replace(/\s+by\s+@[\w-]+(\[bot\])?$/, '')
    const own = /\s+\(#(\d+)\)$/.exec(title)
    if (own) {
      pr ??= Number(own[1])
      title = title.slice(0, own.index)
    }
    if (title) changes.push({ title, pr })
  }
  return changes
}

const unescape = (html: string): string =>
  html.replace(
    /&(lt|gt|quot|#39|apos|amp);/g,
    (_, e: string) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", amp: '&' })[e] ?? '',
  )

/** The releases of GitHub's Atom feed: each list item of a release's notes, as a line `changesOf` reads. */
export function releasesOfFeed(xml: string): ReleaseNotes[] {
  const releases: ReleaseNotes[] = []
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const tag = /<id>[^<]*\/([^/<]+)<\/id>/.exec(entry)?.[1]
    if (!tag) continue
    const html = unescape(/<content[^>]*>([\s\S]*?)<\/content>/.exec(entry)?.[1] ?? '')
    const lines = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(
      ([, li]) =>
        `* ${unescape(li.replace(/<[^>]+>/g, ''))
          .replace(/\s+/g, ' ')
          .trim()}`,
    )
    releases.push({
      version: tag.replace(/^v/, ''),
      date: /<updated>([^<]+)<\/updated>/.exec(entry)?.[1],
      changes: changesOf(lines.join('\n')),
    })
  }
  return releases
}
