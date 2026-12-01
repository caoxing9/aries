// How long ago something was, as the lists say it: briefly ("5m", "now")
// or in words ("5 minutes ago", "刚刚").

import { isZh, t } from './i18n'

/** `iso`'s time in ms, or null when it does not parse. */
const msOf = (iso: string | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

/** Briefly: `now`, `5m`, `3h`, `2d`, `4mo`; empty when `iso` does not parse. */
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

/** In words: "just now", "5 minutes ago" / "刚刚", "5 分钟前"; empty when `iso` does not parse. */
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
