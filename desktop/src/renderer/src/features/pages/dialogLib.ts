// What the pages' dialogs work out, apart from how they look: the projects
// to import grouped by repository, and a time as the NSH app writes it long.

import { isZh } from '@/i18n'
import type { ImportProject } from './records'

/** By repository (every clone and worktree of one origin together), and the folders that are none. */
export function importGroups(projects: ImportProject[]): { groups: [string, ImportProject[]][]; other: ImportProject[] } {
  const groups: [string, string, ImportProject[]][] = []
  const other: ImportProject[] = []
  for (const p of projects) {
    if (!p.git) {
      other.push(p)
      continue
    }
    const key = p.remoteKey ?? `path:${p.path}`
    const found = groups.find(([k]) => k === key)
    if (found) found[2].push(p)
    else groups.push([key, p.repository ?? p.title, [p]])
  }
  return { groups: groups.map(([, label, of]) => [label, of]), other }
}

/** `3 hours ago`, as the NSH app writes a time long (`ago_long`). */
export function agoLong(iso: string, now = Date.now()): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const n = Math.max(0, Math.round((now - at) / 1000))
  const zh = isZh()
  if (n < 60) return zh ? '刚刚' : 'just now'
  const [count, en, cn] =
    n < 3600
      ? [Math.floor(n / 60), 'minute', '分钟']
      : n < 86_400
        ? [Math.floor(n / 3600), 'hour', '小时']
        : n < 86_400 * 30
          ? [Math.floor(n / 86_400), 'day', '天']
          : n < 86_400 * 365
            ? [Math.floor(n / (86_400 * 30)), 'month', '个月']
            : [Math.floor(n / (86_400 * 365)), 'year', '年']
  return zh ? `${count} ${cn}前` : `${count} ${en}${count === 1 ? '' : 's'} ago`
}

