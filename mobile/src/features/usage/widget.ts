import { type ProviderUsage, type Report, tokensTotal, type UsageWindow, windowCadenceSeconds } from '@aries/core/usage'
import { readWidgetSnapshot, widgetsSupported, writeWidgetSnapshot } from '../../../modules/aries-widgets'

export interface WidgetWindow {
  left: number
  resets?: number
}

export interface WidgetAccount {
  id: string
  name: string
  family: string
  plan?: string
  windows: WidgetWindow[]
}

export interface WidgetTotals {
  tokens: number
  cost: number
  unpriced: number
}

export interface WidgetUsage {
  lastDay: number
  days: number[]
  today: WidgetTotals
  month: WidgetTotals
  models: { name: string; tokens: number }[]
  other: number
}

export interface WidgetSnapshot {
  v: 1
  zh: boolean
  host: string
  hostName: string
  accounts?: WidgetAccount[]
  accountsAt?: number
  usage?: WidgetUsage
  usageAt?: number
}

const HOUR5 = 5 * 3600
const WEEK = 7 * 86_400
const MONTH = 30 * 86_400

const pct = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10

function boundingWindows(p: ProviderUsage): UsageWindow[] {
  const read = p.windows.filter((w) => w.used !== undefined)
  const of = (s: number) => read.filter((w) => windowCadenceSeconds(w) === s)
  const weeklyAll = of(WEEK)
  const weeklyGeneral = weeklyAll.filter((w) => !/^weekly_(model|surface)_/.test(w.id))
  const primary = [...of(HOUR5), ...(weeklyGeneral.length ? weeklyGeneral : weeklyAll)]
  if (primary.length) return primary
  const monthly = of(MONTH)
  return monthly.length ? monthly : read
}

export function widgetAccounts(list: readonly ProviderUsage[]): WidgetAccount[] {
  return list.flatMap((p) => {
    const windows = boundingWindows(p).map((w): WidgetWindow => {
      const resets = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN
      return {
        left: pct(100 - (w.used ?? 0)),
        ...(Number.isFinite(resets) ? { resets: Math.round(resets / 1000) } : {}),
      }
    })
    if (!windows.length) return []
    return [
      {
        id: p.id,
        name: p.name,
        family: p.family ?? p.id,
        ...(p.plan ? { plan: p.plan } : {}),
        windows,
      },
    ]
  })
}

const MODELS_SHOWN = 3

export function widgetUsage(report: Report): WidgetUsage {
  const totals = (t: Report['month']['totals']): WidgetTotals => ({
    tokens: tokensTotal(t.tokens),
    cost: Math.round(t.cost * 100) / 100,
    unpriced: t.unpriced,
  })
  const byModel = new Map<string, number>()
  for (const m of report.month.models) byModel.set(m.model, (byModel.get(m.model) ?? 0) + tokensTotal(m.totals.tokens))
  const ranked = [...byModel].sort((a, b) => b[1] - a[1])
  const monthTokens = tokensTotal(report.month.totals.tokens)
  const models = ranked.slice(0, MODELS_SHOWN).map(([name, tokens]) => ({ name, tokens }))
  return {
    lastDay: report.lastDay,
    days: report.month.days.map((d) => tokensTotal(d.tokens)),
    today: totals(report.today.totals),
    month: totals(report.month.totals),
    models,
    other: Math.max(0, monthTokens - models.reduce((s, m) => s + m.tokens, 0)),
  }
}

export function nextSnapshot(
  kept: WidgetSnapshot | null,
  now: { host: string; hostName: string; zh: boolean; at: number },
  limits: readonly ProviderUsage[] | null,
  report: Report | null,
): WidgetSnapshot {
  const same = kept?.v === 1 && kept.host === now.host ? kept : null
  const accounts = limits ? widgetAccounts(limits) : null
  const snapshot: WidgetSnapshot = { v: 1, zh: now.zh, host: now.host, hostName: now.hostName }
  if (accounts) Object.assign(snapshot, { accounts, accountsAt: now.at })
  else if (same?.accounts) Object.assign(snapshot, { accounts: same.accounts, accountsAt: same.accountsAt })
  if (report) Object.assign(snapshot, { usage: widgetUsage(report), usageAt: now.at })
  else if (same?.usage) Object.assign(snapshot, { usage: same.usage, usageAt: same.usageAt })
  return snapshot
}

export function saveForWidgets(
  now: { host: string; hostName: string; zh: boolean; at: number },
  limits: readonly ProviderUsage[] | null,
  report: Report | null,
): void {
  if (!widgetsSupported() || (!limits?.length && !report)) return
  let kept: WidgetSnapshot | null = null
  try {
    kept = JSON.parse(readWidgetSnapshot() || 'null') as WidgetSnapshot | null
  } catch {
    kept = null
  }
  writeWidgetSnapshot(JSON.stringify(nextSnapshot(kept, now, limits?.length ? limits : null, report)))
}
