import { tf } from './i18n'
import { uuid } from './session'

type Json = Record<string, unknown>

export type Source = 'claude' | 'codex'

export interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface Totals {
  tokens: Tokens
  cost: number
  unpriced: number
  responses: number
}

export interface ModelRow {
  source: Source
  model: string
  priced: boolean
  totals: Totals
}

export interface Stats {
  totals: Totals
  models: ModelRow[]
  days: Totals[]
}

export type Range = 'today' | 'week' | 'month'

export interface Report {
  today: Stats
  week: Stats
  month: Stats
  lastDay: number
  files: number
}

const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)

function tokensFrom(v: unknown): Tokens | null {
  if (!Array.isArray(v) || v.length < 4 || !v.slice(0, 4).every((x) => typeof x === 'number')) return null
  return { input: v[0], output: v[1], cacheRead: v[2], cacheWrite: v[3] }
}

function totalsFrom(v: unknown): Totals | null {
  const o = obj(v)
  const tokens = tokensFrom(o?.t)
  if (!o || !tokens || typeof o.c !== 'number' || typeof o.u !== 'number' || typeof o.r !== 'number') return null
  return { tokens, cost: o.c, unpriced: o.u, responses: o.r }
}

function statsFrom(v: unknown): Stats | null {
  const o = obj(v)
  const totals = totalsFrom(o?.totals)
  if (!o || !totals || !Array.isArray(o.models) || !Array.isArray(o.days)) return null
  const models = o.models.flatMap((m): ModelRow[] => {
    const r = obj(m)
    const t = totalsFrom(r?.t)
    if (!r || !t || typeof r.m !== 'string') return []
    return [{ source: r.s === 'claude' ? 'claude' : 'codex', model: r.m, priced: r.p === true, totals: t }]
  })
  const days = o.days.map(totalsFrom).filter((d): d is Totals => d !== null)
  return { totals, models, days }
}

export function reportFromJson(v: unknown): Report | null {
  const o = obj(v)
  if (!o) return null
  const today = statsFrom(o.today)
  const week = statsFrom(o.week)
  const month = statsFrom(o.month)
  if (!today || !week || !month || typeof o.lastDay !== 'number') return null
  return { today, week, month, lastDay: o.lastDay, files: typeof o.files === 'number' ? o.files : 0 }
}

export const tokensTotal = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite

export function cacheHitRate(t: Tokens): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite
  return prompt > 0 ? t.cacheRead / prompt : null
}

export const hitRate = (t: Tokens): string => {
  const r = cacheHitRate(t)
  return r === null ? '—' : `${Math.round(r * 100)}%`
}

export interface UsageWindow {
  id: string
  label: string
  kind?: string
  group?: string
  used?: number
  resetsAt?: string
}

export interface ProviderUsage {
  id: string
  family?: string
  name: string
  plan?: string
  error?: string
  updateProgram?: string
  windows: UsageWindow[]
}

const s = (v: unknown, key: string): string | undefined => {
  const x = obj(v)?.[key]
  return typeof x === 'string' ? x : undefined
}
const n = (v: unknown, key: string): number | undefined => {
  const x = obj(v)?.[key]
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined
}
const list = (v: unknown, key: string): unknown[] => {
  const x = obj(v)?.[key]
  return Array.isArray(x) ? x : []
}
const filled = (x: string | undefined): string | undefined => (x && x.trim() ? x : undefined)

const KIND_ORDER: Record<string, number> = { session: 0, weekly: 1, monthly: 2, other: 3 }

function inferWindowKind(w: Pick<UsageWindow, 'id' | 'label' | 'kind'>): string {
  if (w.kind && w.kind in KIND_ORDER) return w.kind
  const text = `${w.id} ${w.label}`.toLowerCase()
  if (/five_hour|5h|5-hour|session/.test(text)) return 'session'
  if (/week|seven_day|7d/.test(text)) return 'weekly'
  if (/month/.test(text)) return 'monthly'
  return 'other'
}

function antigravityGroupMeta(w: Pick<UsageWindow, 'id' | 'label' | 'group'>): { rank: number; key: string } {
  const sep = w.label.indexOf(' · ')
  const groupText = (w.group ?? (sep > 0 ? w.label.slice(0, sep) : '')).trim().toLowerCase()
  const idLower = w.id.toLowerCase()
  const idPrefix = idLower.includes('-') ? idLower.slice(0, idLower.lastIndexOf('-')) : ''
  const key = (groupText && groupText !== 'antigravity' ? groupText : '') || idPrefix || idLower
  if (idPrefix === 'gemini' || idPrefix.startsWith('gemini-') || groupText.startsWith('gemini')) {
    return { rank: 0, key }
  }
  if (idPrefix === '3p' || idPrefix.startsWith('3p-') || groupText.includes('claude') || groupText.includes('gpt')) {
    return { rank: 1, key }
  }
  return { rank: 2, key }
}

export function sortUsageWindows<T extends Pick<UsageWindow, 'id' | 'label' | 'kind' | 'group'>>(
  family: string | undefined,
  windows: readonly T[],
): T[] {
  if (windows.length < 2) return [...windows]
  if (family === 'antigravity' || windows.some((w) => w.group || /^(gemini|3p)-/i.test(w.id))) {
    return [...windows].sort((a, b) => {
      const ga = antigravityGroupMeta(a)
      const gb = antigravityGroupMeta(b)
      return (
        ga.rank - gb.rank ||
        ga.key.localeCompare(gb.key) ||
        (KIND_ORDER[inferWindowKind(a)] ?? 3) - (KIND_ORDER[inferWindowKind(b)] ?? 3) ||
        a.id.localeCompare(b.id)
      )
    })
  }
  return [...windows].sort((a, b) => (KIND_ORDER[inferWindowKind(a)] ?? 3) - (KIND_ORDER[inferWindowKind(b)] ?? 3))
}

function mergeLegacySplitUsage(entries: ProviderUsage[]): ProviderUsage[] {
  const byId = new Map<string, ProviderUsage>()
  const out: ProviderUsage[] = []
  const splitName = (name: string): [string, string | undefined] => {
    const at = name.indexOf(' · ')
    return at > 0 ? [name.slice(0, at).trim(), name.slice(at + 3).trim() || undefined] : [name, undefined]
  }
  const slugifyGroup = (group: string, fallback: string) => {
    const low = group.toLowerCase()
    if (low.startsWith('gemini')) return 'gemini'
    if (low.includes('claude') || low.includes('gpt')) return '3p'
    return fallback
  }
  const tagWindows = (windows: UsageWindow[], group: string | undefined, groupIdx: number): UsageWindow[] => {
    if (!group) return windows
    const prefix = slugifyGroup(group, `g${groupIdx}`)
    return windows.map((w) => {
      const id = w.id.startsWith(`${prefix}-`) ? w.id : `${prefix}-${w.id}`
      const short = inferWindowKind(w) === 'session' ? '5h' : w.label
      const label = w.label.includes(' · ') ? w.label : `${group} · ${short}`
      return { ...w, id, group: w.group ?? group, label }
    })
  }
  const legacyBases = new Map<string, string>()
  for (const entry of entries) {
    const m = /^(.+)\/(\d+)$/.exec(entry.id)
    if (m && !entry.family) {
      const base = byId.get(m[1])
      const [childLabel, childGroup] = splitName(entry.name)
      if (base && childGroup) {
        const knownLabel = legacyBases.get(base.id)
        const [baseLabel, baseGroup] = splitName(base.name)
        const canFold =
          (knownLabel !== undefined && childLabel === knownLabel) ||
          (!base.family && baseGroup !== undefined && childLabel === baseLabel)
        if (canFold) {
          if (knownLabel === undefined) {
            legacyBases.set(base.id, baseLabel)
            base.name = baseLabel
            base.windows = tagWindows(base.windows, baseGroup, 1)
          }
          const extra = tagWindows(entry.windows, childGroup, Number(m[2]))
          const seenIds = new Set(base.windows.map((w) => w.id))
          for (const w of extra) {
            if (!seenIds.has(w.id)) {
              base.windows.push(w)
              seenIds.add(w.id)
            }
          }
          base.family = 'antigravity'
          continue
        }
      }
    }
    const copy: ProviderUsage = { ...entry, windows: [...entry.windows] }
    byId.set(copy.id, copy)
    out.push(copy)
  }
  for (const entry of out) {
    entry.windows = sortUsageWindows(entry.family, entry.windows)
  }
  return out
}

export function usageOf(payload: unknown): ProviderUsage[] {
  const parsed = list(payload, 'providers').flatMap((p): ProviderUsage[] => {
    const name = filled(s(p, 'displayName')) ?? s(p, 'providerId')
    if (!name) return []
    return [
      {
        id: s(p, 'providerId') ?? name,
        family: filled(s(p, 'family')),
        name,
        plan: filled(s(p, 'planLabel')),
        error: filled(s(p, 'error')),
        updateProgram: filled(s(p, 'updateProgram')),
        windows: list(p, 'windows').flatMap((w): UsageWindow[] => {
          const label = s(w, 'label')
          if (!label) return []
          const remaining = n(w, 'remainingPct')
          const used = n(w, 'usedPct') ?? (remaining !== undefined ? 100 - remaining : undefined)
          return [
            {
              id: s(w, 'id') ?? label,
              kind: filled(s(w, 'kind')),
              group: filled(s(w, 'group')),
              label,
              used,
              resetsAt: filled(s(w, 'resetsAt')),
            },
          ]
        }),
      },
    ]
  })
  return mergeLegacySplitUsage(parsed)
}

export function windowEffectiveUsed(w: UsageWindow, now = Date.now()): { used: number; resets?: number } | null {
  if (w.used === undefined) return null
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN
  if (Number.isFinite(resets) && resets <= now) return { used: 0 }
  return { used: Math.min(100, Math.max(0, w.used)), resets: Number.isFinite(resets) ? resets : undefined }
}

export function windowRemainingPct(w: UsageWindow, now = Date.now()): { left: number; resets?: number } | null {
  const eff = windowEffectiveUsed(w, now)
  if (!eff) return null
  return { left: Math.min(100, Math.max(0, 100 - eff.used)), resets: eff.resets }
}

export function windowCadenceSeconds(w: Pick<UsageWindow, 'id' | 'label' | 'kind'>): number | null {
  const k = inferWindowKind(w)
  if (k === 'session') return 5 * 3600
  if (k === 'weekly') return 7 * 86_400
  if (k === 'monthly') return 30 * 86_400
  return null
}

export function windowMatchesModel(
  family: string | undefined,
  w: Pick<UsageWindow, 'id' | 'label' | 'group'>,
  model?: string,
): boolean {
  if (!model?.trim()) return true
  const m = model.trim().toLowerCase()
  const isAgy = family === 'antigravity' || /^(gemini|3p)-/i.test(w.id)
  if (isAgy) {
    const id = w.id.toLowerCase()
    const group = (w.group ?? w.label).toLowerCase()
    const isGeminiPool = id.startsWith('gemini-') || group.startsWith('gemini')
    const is3pPool = id.startsWith('3p-') || group.includes('claude') || group.includes('gpt')
    if (!isGeminiPool && !is3pPool) return true
    const isGeminiModel = m.includes('gemini')
    const is3pModel = /(?:claude|gpt|opus|sonnet|haiku)|\b(?:o1|o3|o4)(?:[-._\d]|$)/.test(m)
    if (!isGeminiModel && !is3pModel) return true
    return isGeminiModel ? isGeminiPool : is3pPool
  }
  if (w.id.startsWith('weekly_model_')) {
    const slug = w.id.slice('weekly_model_'.length).replace(/_/g, '')
    return slug.length > 0 && m.replace(/[^a-z0-9]/g, '').includes(slug)
  }
  if (w.id.startsWith('weekly_surface_')) {
    return false
  }
  return true
}

export function limitWindow(
  p: ProviderUsage,
  seconds: number,
  now = Date.now(),
  model?: string,
): { pct: number; resets?: number } | null {
  const matching = p.windows.filter((x) => x.used !== undefined && windowCadenceSeconds(x) === seconds)
  if (!matching.length) return null
  const hasModel = Boolean(model?.trim())
  const family = inferUsageFamily(p)
  const pool = hasModel ? matching.filter((x) => windowMatchesModel(family, x, model)) : matching
  if (!pool.length) return null
  const general = pool.filter((x) => !x.group && !/^weekly_(model|surface)_/.test(x.id) && !/^(gemini|3p)-/i.test(x.id))
  const candidates = !hasModel && general.length ? general : pool
  const chosen = candidates
    .map((w) => ({ w, eff: windowEffectiveUsed(w, now) }))
    .filter((item): item is { w: UsageWindow; eff: { used: number; resets?: number } } => item.eff !== null)
    .sort((a, b) => b.eff.used - a.eff.used || a.w.id.length - b.w.id.length)[0]
  if (!chosen) return null
  return chosen.eff.resets !== undefined
    ? { pct: chosen.eff.used, resets: chosen.eff.resets }
    : { pct: chosen.eff.used }
}

const KNOWN_FAMILIES = new Set(['antigravity', 'claude', 'codex', 'grok', 'gemini'])

export function inferUsageFamily(
  p: Pick<ProviderUsage, 'id' | 'family'>,
  providers?: readonly { id: string; family?: string }[],
): string {
  if (p.family) return p.family
  const match = providers?.find((a) => a.id === p.id)
  if (match?.family) return match.family
  if (KNOWN_FAMILIES.has(p.id)) return p.id
  return p.id
}

export function familyDisplayName(family: string, fallback?: string): string {
  switch (family) {
    case 'antigravity':
      return 'Antigravity'
    case 'codex':
      return 'Codex'
    case 'claude':
      return 'Claude'
    case 'grok':
      return 'Grok'
    case 'gemini':
      return 'Gemini'
    default:
      return fallback || family
  }
}

export function compactWindowParts(w: Pick<UsageWindow, 'id' | 'label' | 'kind' | 'group'>): {
  group?: string
  cadence: string
} {
  const kind = inferWindowKind(w)
  const cadence = kind === 'session' ? '5h' : kind === 'weekly' ? '7d' : kind === 'monthly' ? '30d' : w.label
  const rawGroup = w.group ?? (w.label.includes(' · ') ? w.label.split(' · ')[0].trim() : undefined)
  if (rawGroup) {
    const low = rawGroup.toLowerCase()
    const group = low.startsWith('gemini')
      ? 'Gemini'
      : low.includes('claude') || low.includes('gpt')
        ? 'Claude/GPT'
        : rawGroup === 'Weekly'
          ? w.label.split(' · ').slice(1).join(' · ').trim() || undefined
          : rawGroup
    if (group) return { group, cadence }
  }
  const prefixMatch = /^(.+?)\s+(?:weekly|week|7d|5h|session|monthly|month|30d)$/i.exec(w.label.trim())
  if (prefixMatch) {
    const candidate = prefixMatch[1].trim()
    if (candidate && !/^(5[- ]?hour|session|weekly|week|7d|monthly|month|30d|plan|all)$/i.test(candidate)) {
      return { group: candidate, cadence }
    }
  }
  const scopedId = /^weekly_(?:model|surface)_(.+)$/i.exec(w.id.trim())
  if (scopedId) {
    const name = scopedId[1]
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join(' ')
    if (name) return { group: name, cadence }
  }
  return { cadence }
}

export interface AccountQuotaSummary {
  h5: number | null
  d7: number | null
  d30: number | null
  effective: number | null
}

export function accountQuotaSummary(acct: ProviderUsage, now = Date.now(), model?: string): AccountQuotaSummary {
  const items = acct.windows.flatMap((w) => {
    const rem = windowRemainingPct(w, now)
    return rem ? [{ w, left: rem.left }] : []
  })
  if (!items.length) return { h5: null, d7: null, d30: null, effective: null }
  const hasModel = Boolean(model?.trim())
  const family = inferUsageFamily(acct)
  const pool = hasModel ? items.filter(({ w }) => windowMatchesModel(family, w, model)) : items
  if (!pool.length) return { h5: null, d7: null, d30: null, effective: null }

  const minOf = (arr: { left: number }[]) => (arr.length ? Math.round(Math.min(...arr.map((x) => x.left))) : null)

  const session = pool.filter(({ w }) => windowCadenceSeconds(w) === 5 * 3600)
  const weeklyAll = pool.filter(({ w }) => windowCadenceSeconds(w) === 7 * 86_400)
  const weeklyGeneral = weeklyAll.filter(({ w }) => !/^weekly_(model|surface)_/.test(w.id))
  const monthly = pool.filter(({ w }) => windowCadenceSeconds(w) === 30 * 86_400)

  const h5 = minOf(session)
  const d7 = minOf(hasModel ? weeklyAll : weeklyGeneral.length ? weeklyGeneral : weeklyAll)
  const d30 = minOf(monthly)

  const primary = [h5, d7].filter((v): v is number => v !== null)
  const effective = primary.length ? Math.min(...primary) : (d30 ?? minOf(pool))
  return { h5, d7, d30, effective }
}

export function accountSummaryLeft(acct: ProviderUsage, now = Date.now(), model?: string): number | null {
  return accountQuotaSummary(acct, now, model).effective
}

export interface UsageColumn {
  id: string
  label: string
  kind?: string
  group?: string
  avgLeft: number | null
}

export interface UsageFamilyGroup {
  family: string
  name: string
  accounts: ProviderUsage[]
  columns: UsageColumn[]
  summaryLeft: number | null
  healthyCount: number
  lowCount: number
  exhaustedCount: number
}

export function groupUsageByFamily(
  list: readonly ProviderUsage[],
  providers?: readonly { id: string; family?: string; label?: string }[],
  now = Date.now(),
): UsageFamilyGroup[] {
  const map = new Map<string, ProviderUsage[]>()
  for (const entry of list) {
    const fam = inferUsageFamily(entry, providers)
    const bucket = map.get(fam)
    if (bucket) bucket.push(entry)
    else map.set(fam, [entry])
  }
  const groups: UsageFamilyGroup[] = []
  for (const [family, accounts] of map) {
    const colMap = new Map<string, UsageWindow>()
    for (const acct of accounts) {
      for (const w of acct.windows) {
        if (!colMap.has(w.id)) colMap.set(w.id, w)
      }
    }
    const ordered = sortUsageWindows(family, [...colMap.values()])
    const columns: UsageColumn[] = ordered.map((col) => {
      const lefts: number[] = []
      for (const acct of accounts) {
        const found = acct.windows.find((w) => w.id === col.id)
        const rem = found ? windowRemainingPct(found, now) : null
        if (rem !== null) lefts.push(rem.left)
      }
      const avgLeft = lefts.length ? Math.round(lefts.reduce((a, b) => a + b, 0) / lefts.length) : null
      return { id: col.id, label: col.label, kind: col.kind, group: col.group, avgLeft }
    })

    const weeklyCols = columns.filter((c) => windowCadenceSeconds(c) === 7 * 86_400 && c.avgLeft !== null)
    const generalWeekly = weeklyCols.filter((c) => !/^weekly_(model|surface)_/.test(c.id))
    const sessionCols = columns.filter((c) => windowCadenceSeconds(c) === 5 * 3600 && c.avgLeft !== null)
    const summaryTargets = generalWeekly.length
      ? generalWeekly
      : weeklyCols.length
        ? weeklyCols
        : sessionCols.length
          ? sessionCols
          : columns.filter((c) => c.avgLeft !== null)
    const summaryLeft = summaryTargets.length ? Math.min(...summaryTargets.map((c) => c.avgLeft!)) : null

    let healthyCount = 0
    let lowCount = 0
    let exhaustedCount = 0
    for (const acct of accounts) {
      const lefts = acct.windows
        .map((w) => windowRemainingPct(w, now)?.left)
        .filter((v): v is number => v !== undefined)
      if (!lefts.length) continue
      const worst = Math.min(...lefts)
      if (worst <= 0) exhaustedCount += 1
      else if (worst < 25) lowCount += 1
      else healthyCount += 1
    }

    groups.push({
      family,
      name: familyDisplayName(family, accounts[0]?.name),
      accounts,
      columns,
      summaryLeft,
      healthyCount,
      lowCount,
      exhaustedCount,
    })
  }
  return groups
}

export interface ResetOption {
  creditId?: string
  kind: string
  label: string
  description?: string
  count: number
  expiresAt?: string
}

export interface ResetCredits {
  provider: string
  available: number
  options: ResetOption[]
  error?: string
}

export function creditsOf(payload: unknown): ResetCredits[] {
  return list(payload, 'providers').flatMap((p): ResetCredits[] => {
    const provider = s(p, 'provider')
    if (!provider) return []
    return [
      {
        provider,
        available: n(p, 'available') ?? 0,
        error: s(p, 'error'),
        options: list(p, 'options').flatMap((o): ResetOption[] => {
          const label = s(o, 'label')
          if (!label) return []
          return [
            {
              creditId: s(o, 'creditId'),
              kind: s(o, 'kind') ?? '',
              label,
              description: s(o, 'description'),
              count: n(o, 'count') ?? 0,
              expiresAt: s(o, 'expiresAt'),
            },
          ]
        }),
      },
    ]
  })
}

export interface Point {
  at: number
  pct: number
  resets: number | null
}

export type LimitHistory = Record<string, Point[]>

const KEEP_SECS = 30 * 86_400
const MAX_POINTS = 400
const MAX_WINDOWS = 64
const SAME_READING_GAP = 15 * 60
const RESET_SLACK = 10 * 60

export const nowSecs = (): number => Math.floor(Date.now() / 1000)

export function rfc3339(at: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?/.exec(at)
  if (!m) return null
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number)
  let secs = Date.UTC(y, mo - 1, d, h, mi, sec) / 1000
  const zone = m[7]
  if (zone && zone !== 'Z') {
    const sign = zone[0] === '+' ? 1 : -1
    secs -= sign * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(4, 6)) * 60)
  }
  return secs
}

function sameWindow(a: number | null, b: number | null): boolean {
  if (a !== null && b !== null) return Math.abs(a - b) <= RESET_SLACK
  return a === null && b === null
}

export function recordLimit(h: LimitHistory, key: string, at: number, pct: number, resets: number | null): boolean {
  const points = (h[key] ??= [])
  const last = points[points.length - 1]
  if (last && last.pct === pct && sameWindow(last.resets, resets) && at - last.at < SAME_READING_GAP) return false
  points.push({ at, pct, resets })
  h[key] = points.filter((p) => at - p.at <= KEEP_SECS).slice(-MAX_POINTS)
  for (const [k, l] of Object.entries(h)) {
    const tail = l[l.length - 1]
    if (!tail || at - tail.at > KEEP_SECS) delete h[k]
  }
  const keys = Object.keys(h)
  if (keys.length > MAX_WINDOWS) {
    keys
      .sort((a, b) => (h[a].at(-1)?.at ?? 0) - (h[b].at(-1)?.at ?? 0))
      .slice(0, keys.length - MAX_WINDOWS)
      .forEach((k) => delete h[k])
  }
  return true
}

export function currentWindow(points: Point[], resets: number | null): Point[] {
  let start = points.length
  while (start > 0) {
    const p = points[start - 1]
    if (!sameWindow(p.resets, resets)) break
    if (start < points.length && points[start].pct < p.pct) break
    start -= 1
  }
  return points.slice(start)
}

export function windowLength(id: string, label: string): number | null {
  const w = `${id} ${label}`.toLowerCase()
  if (['five_hour', '5h', '5-hour', 'session'].some((x) => w.includes(x))) return 5 * 3600
  if (['week', 'seven_day', '7d'].some((x) => w.includes(x))) return 7 * 86_400
  if (w.includes('daily') || w.includes('day')) return 86_400
  return null
}

export function forecast(
  points: Point[],
  now: number,
  pct: number,
  resets: number | null,
  length: number | null,
): number | null {
  if (resets === null || pct >= 100 || pct <= 0 || resets <= now) return null
  let rate: number | null = null
  if (length !== null) {
    const elapsed = now - (resets - length)
    if (elapsed >= 60) rate = pct / elapsed
  }
  if (rate === null) {
    const first = points[0]
    const last = points[points.length - 1]
    if (first && last) {
      const span = last.at - first.at
      const rise = last.pct - first.pct
      if (span >= 600 && rise > 0) rate = rise / span
    }
  }
  if (rate === null) return null
  const out = now + Math.ceil((100 - pct) / rate)
  return out < resets ? out : null
}

export function civil(days: number): [number, number, number] {
  const d = new Date(days * 86_400_000)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

export function dayLabel(day: number): string {
  const [, m, d] = civil(day)
  return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export const localOffset = (at: number): number => {
  const mins = new Date(at * 1000).getTimezoneOffset()
  return mins === 0 ? 0 : -mins * 60
}

export const localDay = (at: number, offset: (at: number) => number = localOffset): number =>
  Math.floor((at + offset(at)) / 86_400)

export function timeLabel(at: number, offset: (at: number) => number = localOffset): string {
  const local = at + offset(at)
  const secs = ((local % 86_400) + 86_400) % 86_400
  const hm = `${String(Math.floor(secs / 3600)).padStart(2, '0')}:${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}`
  const day = Math.floor(local / 86_400)
  return day === localDay(nowSecs(), offset) ? hm : `${dayLabel(day)} ${hm}`
}

export function compact(v: number): string {
  if (v < 1_000) return String(Math.round(v))
  if (v < 1_000_000) return `${(v / 1e3).toFixed(1)}K`
  if (v < 1_000_000_000) return `${(v / 1e6).toFixed(2)}M`
  return `${(v / 1e9).toFixed(2)}B`
}

export function dollars(v: number): string {
  if (v >= 100) return `$${Math.round(v).toLocaleString('en-US')}`
  return `$${v.toFixed(2)}`
}

export interface SpendResetHooks {
  providerName(provider: string): string
  setUsing(provider: string | null): void
  request(provider: string, requestId: string, creditId?: string): Promise<string>
  notify(message: string, tone?: 'info' | 'error'): void
  refresh(): void
}

export function createResetSpender(hooks: SpendResetHooks): (provider: string, creditId?: string) => Promise<void> {
  const attempts = new Map<string, string>()
  return async (provider: string, creditId?: string): Promise<void> => {
    const name = hooks.providerName(provider)
    const key = `${provider}\u0000${creditId ?? ''}`
    const requestId = attempts.get(key) ?? uuid().replaceAll('-', '')
    attempts.set(key, requestId)
    hooks.setUsing(provider)
    try {
      const outcome = await hooks.request(provider, requestId, creditId)
      for (const k of [...attempts.keys()]) if (k.startsWith(`${provider}\u0000`)) attempts.delete(k)
      hooks.notify(
        outcome === 'reset'
          ? tf('{} limits reset', name)
          : outcome === 'nothing_to_reset'
            ? tf('{} has nothing to reset right now; no credit was used', name)
            : outcome === 'already_redeemed'
              ? tf('That {} reset was already used', name)
              : outcome === 'no_credit'
                ? tf('{} has no reset credits left', name)
                : tf('{} answered: {}', name, outcome),
      )
      hooks.refresh()
      setTimeout(hooks.refresh, 3000)
    } catch (error) {
      const e = (error as Error).message
      if (!/could not confirm|did not answer|timed out/.test(e)) attempts.delete(key)
      hooks.notify(tf('Could not use the reset: {}', e), 'error')
    } finally {
      hooks.setUsing(null)
    }
  }
}
