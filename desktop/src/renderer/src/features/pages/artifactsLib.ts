// What the Artifacts page says of a file: when it was made, and whether a
// search finds it.

import { t } from '@/i18n'

const pad = (n: number) => String(n).padStart(2, '0')

/** "Today 14:32", "Yesterday 09:05", else the date. */
export function whenLabel(ms: number, now = new Date()): string {
  const d = new Date(ms)
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  if (days === 0) return `${t('Today')} ${clock}`
  if (days === 1) return `${t('Yesterday')} ${clock}`
  const date = `${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === now.getFullYear() ? `${date} ${clock}` : `${d.getFullYear()}/${date}`
}

/** Whether a search finds a file: what is said of it (name, folder, conversation, project, agent) holds every word. */
export function matches(query: string, haystack: string[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const text = haystack.join('\n').toLowerCase()
  return words.every((w) => text.includes(w))
}

/** The tab that holds the pages, pictures and videos together: what is made to be looked at, and the page's first. */
export const MEDIA = 'media'

/** Whether a file of `kind` is in `tab`: documents (a README, a tool's text output) are a tab of their own, not mixed in with the rest. */
export const inTab = (tab: string, kind: string): boolean => (tab === MEDIA ? kind !== 'document' : kind === tab)

/** The tab to show: the chosen one, but the documents' when documents are all there are. */
export function tabShown(tab: string, kinds: string[]): string {
  return tab === MEDIA && !kinds.some((k) => k !== 'document') ? 'document' : tab
}
