// What the Home Screen widgets show (`targets/live-activity/UsageWidgets.swift`):
// the plan limits and the session-log report of the computer in use, as
// the Usage tab last read them, kept in the app group for the widget to read.
// A widget cannot reach the computer itself (the link is the app's), so the
// app asks again now and then while it is open (`startWidgetSync`) and
// writes what came; the widget says how old it is.

import { type ProviderUsage, type Report, tokensTotal, type UsageWindow, windowCadenceSeconds } from '@aries/core/usage'
import { readWidgetSnapshot, widgetsSupported, writeWidgetSnapshot } from '../../../modules/aries-widgets'

/** A limit window as the widget reads it: what is left (percent) and when it resets (Unix seconds). */
export interface WidgetWindow {
  left: number
  resets?: number
}

export interface WidgetAccount {
  id: string
  name: string
  /** `claude`, `codex`, `gemini`, `antigravity`, `grok`, …: the mark drawn beside it. */
  family: string
  plan?: string
  /** The windows that bound it (its 5-hour and weekly ones, else what it has): the tightest is shown. */
  windows: WidgetWindow[]
}

export interface WidgetTotals {
  tokens: number
  /** USD at API list prices, of the priced models. */
  cost: number
  /** Tokens of models without a known price. */
  unpriced: number
}

export interface WidgetUsage {
  /** The computer's local day (days since the epoch) of the last column. */
  lastDay: number
  /** Tokens a day, oldest first, the last 30 days. */
  days: number[]
  today: WidgetTotals
  month: WidgetTotals
  /** The models with the most tokens in 30 days, most first; the rest in `other`. */
  models: { name: string; tokens: number }[]
  other: number
}

export interface WidgetSnapshot {
  v: 1
  zh: boolean
  /** The computer these are of. */
  host: string
  hostName: string
  accounts?: WidgetAccount[]
  /** When the limits were read (Unix seconds). */
  accountsAt?: number
  usage?: WidgetUsage
  /** When the report was read (Unix seconds). */
  usageAt?: number
}

const HOUR5 = 5 * 3600
const WEEK = 7 * 86_400
const MONTH = 30 * 86_400

const pct = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10

/** The windows that bound an account, as `accountQuotaSummary` takes them: 5-hour and general weekly, else monthly, else all. */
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
  // A model from both agents (or in two rows) is one.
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

/**
 * The snapshot to keep: what was just read, over what was kept of the same
 * computer (a part not read this time stays as it was, with its own time).
 */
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

/** Keeps what the Usage tab now has for the widgets (nothing on Android, or a build without them). */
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
