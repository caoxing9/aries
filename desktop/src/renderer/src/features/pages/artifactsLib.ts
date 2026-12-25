import { t } from '@/i18n'

const pad = (n: number) => String(n).padStart(2, '0')

export function whenLabel(ms: number, now = new Date()): string {
  const d = new Date(ms)
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  if (days === 0) return `${t('Today')} ${clock}`
  if (days === 1) return `${t('Yesterday')} ${clock}`
  const date = `${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === now.getFullYear() ? `${date} ${clock}` : `${d.getFullYear()}/${date}`
}

export function matches(query: string, haystack: string[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const text = haystack.join('\n').toLowerCase()
  return words.every((w) => text.includes(w))
}

export const MEDIA = 'media'

export const inTab = (tab: string, kind: string): boolean => (tab === MEDIA ? kind !== 'document' : kind === tab)

export function tabShown(tab: string, kinds: string[]): string {
  return tab === MEDIA && !kinds.some((k) => k !== 'document') ? 'document' : tab
}
