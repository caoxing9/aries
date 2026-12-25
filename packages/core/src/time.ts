import { isZh, t } from './i18n'

const msOf = (iso: string | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

export function ago(iso: string | undefined, now = Date.now()): string {
  const then = msOf(iso)
  if (then === null) return ''
  const s = Math.max(0, Math.floor((now - then) / 1000))
  if (s < 60) return t('now')
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  if (s < 86_400 * 30) return `${Math.floor(s / 86_400)}d`
  return `${Math.floor(s / (86_400 * 30))}mo`
}

export function agoLong(iso: string | undefined, now = Date.now()): string {
  const then = msOf(iso)
  if (then === null) return ''
  const s = Math.max(0, Math.floor((now - then) / 1000))
  const zh = isZh()
  if (s < 60) return zh ? '刚刚' : 'just now'
  const [n, en, cn] =
    s < 3600
      ? [Math.floor(s / 60), 'minute', '分钟']
      : s < 86_400
        ? [Math.floor(s / 3600), 'hour', '小时']
        : s < 86_400 * 30
          ? [Math.floor(s / 86_400), 'day', '天']
          : s < 86_400 * 365
            ? [Math.floor(s / (86_400 * 30)), 'month', '个月']
            : [Math.floor(s / (86_400 * 365)), 'year', '年']
  return zh ? `${n} ${cn}前` : `${n} ${en}${n === 1 ? '' : 's'} ago`
}

export function dayOf(ms: number, now = new Date()): string {
  const d = new Date(ms)
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000)
  if (days === 0) return t('Today')
  if (days === 1) return t('Yesterday')
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
