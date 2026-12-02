// When a schedule runs, picked without writing cron: every so often, every
// day at a time, or on days of the week at a time. What is sent to the
// service is still a cron expression (`0 9 * * 1-5`), with the time zone of
// this device: the service reads an expression without one as UTC. Its words
// are in English or Chinese, as the UI's language is (`zh` to ask for one).

import { isZh } from '@/i18n'

export type Time = [hour: number, minute: number]

/**
 * "Every `minutes`", as the service takes it: a cron step where the clock
 * divides evenly by it (every 15 minutes, every 6 hours), on the quarter or
 * the hour; otherwise a plain interval (`every:<ms>`), counted from when
 * the schedule is made.
 */
export function every(minutes: number): string {
  const m = Math.max(1, Math.floor(minutes))
  if (m < 60 && 60 % m === 0) return `*/${m} * * * *`
  if (m === 60) return '0 * * * *'
  if (m % 60 === 0 && m < 1440 && 24 % (m / 60) === 0) return `0 */${m / 60} * * *`
  return `every:${m * 60_000}`
}

/** An interval of milliseconds in words. */
export function intervalWords(ms: number, zh = isZh()): string {
  const [n, unit, cn] =
    ms >= 86_400_000 && ms % 86_400_000 === 0
      ? [ms / 86_400_000, 'day', '天']
      : ms >= 3_600_000 && ms % 3_600_000 === 0
        ? [ms / 3_600_000, 'hour', '小时']
        : [Math.floor(ms / 60_000), 'minute', '分钟']
  if (zh) return n === 1 && cn !== '分钟' ? `每${cn}` : `每 ${n} ${cn}`
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`
}

/** A time of day as typed: `9`, `9:30`, `09.30`, `930`, `9：30`. */
export function parseTime(typed: string): Time | null {
  const t = typed.trim()
  const digits = (s: string): number | null => (/^\d{1,2}$/.test(s) ? Number(s) : null)
  let hour: number | null
  let minute: number | null
  const parts = t.split(/[:：. ]/)
  if (parts.length === 2) {
    hour = digits(parts[0].trim())
    minute = digits(parts[1].trim())
  } else if (parts.length > 2) {
    return null
    // oxlint-disable-next-line no-control-regex
  } else if (t.length >= 3 && /^[\x00-\x7f]+$/.test(t)) {
    // `930`: the last two digits are the minutes.
    hour = digits(t.slice(0, -2))
    minute = digits(t.slice(-2))
  } else {
    hour = digits(t)
    minute = 0
  }
  if (hour === null || minute === null || hour >= 24 || minute >= 60) return null
  return [hour, minute]
}

export const formatTime = ([h, m]: Time): string => `${h}:${String(m).padStart(2, '0')}`

/** Every day at a time. */
export const daily = ([hour, minute]: Time): string => `${minute} ${hour} * * *`

/** On `days` (0 is Sunday) at a time; none of them is no schedule, all of them is every day. */
export function weekly(days: number[], time: Time): string | null {
  const list = [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b)
  if (list.length === 0) return null
  if (list.length === 7) return daily(time)
  if (list.join(',') === '1,2,3,4,5') return `${time[1]} ${time[0]} * * 1-5`
  return `${time[1]} ${time[0]} * * ${list.join(',')}`
}

/** What the form shows for an expression: how it repeats and with what. */
export type Picked =
  /** Every `count` of a unit of minutes (1, 60 or 1440). */
  | { kind: 'every'; count: number; unit: 1 | 60 | 1440 }
  | { kind: 'daily'; time: Time }
  /** Days (0 is Sunday) and a time. */
  | { kind: 'weekly'; days: number[]; time: Time }
  | { kind: 'custom'; expression: string }

const step = (s: string): number | null => {
  const m = /^\*\/(\d+)$/.exec(s)
  const n = m ? Number(m[1]) : 0
  return n > 0 ? n : null
}
const number = (s: string, below: number): number | null => (/^\d+$/.test(s) && Number(s) < below ? Number(s) : null)

/** An expression (`0 9 * * 1-5`, `every:<ms>`) as the form's choices; one the form does not write is `custom`. */
export function picked(expression: string): Picked {
  const everyOf = (minutes: number): Picked => {
    const unit = ([1440, 60] as const).find((u) => minutes >= u && minutes % u === 0) ?? 1
    return { kind: 'every', count: minutes / unit, unit }
  }
  const e = expression.trim()
  const interval = /^every:(\d+)$/.exec(e)
  if (interval) return everyOf(Math.max(1, Math.floor(Number(interval[1]) / 60_000)))
  const custom: Picked = { kind: 'custom', expression: e }
  const fields = e.split(/\s+/)
  if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*') return custom
  const [minute, hour, , , weekday] = fields
  if (weekday === '*') {
    const n = step(minute)
    if (n !== null && hour === '*') return everyOf(n)
    if (number(minute, 60) === 0 && hour === '*') return everyOf(60)
    const h = step(hour)
    if (number(minute, 60) === 0 && h !== null) return everyOf(h * 60)
  }
  const h = number(hour, 24)
  const m = number(minute, 60)
  if (h === null || m === null) return custom
  if (weekday === '*') return { kind: 'daily', time: [h, m] }
  const days = daysOf(weekday)
  return days ? { kind: 'weekly', days, time: [h, m] } : custom
}

/** The days a cron day-of-week field names (0 is Sunday), in order. */
function daysOf(field: string): number[] | null {
  const days: number[] = []
  for (const part of field.split(',')) {
    const range = /^(\d+)-(\d+)$/.exec(part)
    if (range) {
      const [a, b] = [Number(range[1]), Number(range[2])]
      if (a > b || b > 7) return null
      for (let d = a; d <= b; d++) days.push(d % 7)
    } else if (/^\d+$/.test(part) && Number(part) <= 7) {
      days.push(Number(part) % 7)
    } else {
      return null
    }
  }
  const list = [...new Set(days)].sort((a, b) => a - b)
  return list.length ? list : null
}

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const DAY_NAMES_ZH = ['日', '一', '二', '三', '四', '五', '六']

/** A day's short name (0 is Sunday). */
export const dayName = (day: number, zh = isZh()): string => (zh ? DAY_NAMES_ZH : DAY_NAMES)[((day % 7) + 7) % 7]

/** A cron expression in words; `cron …` when it is not one of the shapes this file writes. */
export function describe(expression: string, zh = isZh()): string {
  return words(expression, zh) ?? `cron ${expression.trim()}`
}

function words(expression: string, zh: boolean): string | null {
  const e = expression.trim()
  const interval = /^every:(\d+)$/.exec(e)
  if (interval) return intervalWords(Number(interval[1]), zh)
  const fields = e.split(/\s+/)
  if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*') return null
  const [minute, hour, , , weekday] = fields
  if (weekday === '*') {
    const n = step(minute)
    if (n !== null && hour === '*') return zh ? `每 ${n} 分钟` : `Every ${n} minutes`
    if (number(minute, 60) === 0 && hour === '*') return zh ? '每小时' : 'Every hour'
    const h = step(hour)
    if (number(minute, 60) === 0 && h !== null) return zh ? `每 ${h} 小时` : `Every ${h} hours`
  }
  const h = number(hour, 24)
  const m = number(minute, 60)
  if (h === null || m === null) return null
  const time = formatTime([h, m])
  if (weekday === '*') return zh ? `每天 ${time}` : `Every day at ${time}`
  const days = daysOf(weekday)
  if (!days) return null
  const key = days.join(',')
  if (key === '0,1,2,3,4,5,6') return zh ? `每天 ${time}` : `Every day at ${time}`
  if (key === '1,2,3,4,5') return zh ? `工作日 ${time}` : `Weekdays at ${time}`
  if (key === '0,6') return zh ? `周末 ${time}` : `Weekends at ${time}`
  // Monday first, Sunday last, as the form shows them.
  const ordered = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
  const names = ordered.map((d) => dayName(d, zh))
  return zh ? `每周${names.join('、')} ${time}` : `${names.join(', ')} at ${time}`
}

/** The cadence as the service takes it: `every:<ms>` an interval, else cron in this device's zone. */
export function cadenceJson(expression: string, timezone?: string): Record<string, unknown> {
  const interval = /^every:(\d+)$/.exec(expression.trim())
  if (interval) return { type: 'every', everyMs: Number(interval[1]) }
  return { type: 'cron', expression: expression.trim(), ...(timezone ? { timezone } : {}) }
}

/** Whether an expression is something the service can run: five cron fields or an interval. */
export function valid(expression: string): boolean {
  const e = expression.trim()
  if (/^every:\d+$/.test(e)) return Number(e.slice(6)) >= 60_000
  const fields = e.split(/\s+/)
  return fields.length === 5 && fields.every((f) => /^[\d*/,\-A-Za-z]+$/.test(f))
}

export function localZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}
