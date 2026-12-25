import { File, Paths } from 'expo-file-system'
import { create } from 'zustand'
import { createResetSpender } from '@aries/core/usage'
import { session, useActive } from '@/lib/app'
import { useHosts } from '@/lib/hosts'
import { isZh } from '@/lib/i18n'
import { scheduleIdle } from '@/lib/idle'
import { notify } from '@/lib/notice'
import { hostUsage, planLimits, resetCredits, spendResetCredit, UsageUnavailable } from './api'
import {
  type LimitHistory,
  nowSecs,
  type ProviderUsage,
  recordLimit,
  type Report,
  type ResetCredits,
  rfc3339,
  type UsageWindow,
} from './report'
import { saveForWidgets } from './widget'
import { widgetsSupported } from '../../../modules/aries-widgets'

interface UsageState {
  host: string | null
  report: Report | null
  reportUnavailable: boolean
  reading: boolean
  limits: ProviderUsage[] | null
  limitsError?: string
  loadingLimits: boolean
  credits: ResetCredits[] | null
  using: string | null
  history: LimitHistory
}

const historyFile = () => new File(Paths.document, 'usage-history.json')

async function loadHistory(): Promise<LimitHistory> {
  try {
    const file = historyFile()
    if (!file.exists) return {}
    const v = JSON.parse(await file.text()) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as LimitHistory) : {}
  } catch {
    return {}
  }
}

function mergeHistory(loaded: LimitHistory, current: LimitHistory): LimitHistory {
  const merged: LimitHistory = { ...loaded }
  for (const [k, points] of Object.entries(current)) {
    const prev = merged[k]
    if (!prev?.length) {
      merged[k] = points
    } else if (points.length) {
      const seen = new Set(prev.map((p) => p.at))
      const combined = [...prev]
      for (const p of points) {
        if (!seen.has(p.at)) combined.push(p)
      }
      combined.sort((a, b) => a.at - b.at)
      merged[k] = combined
    }
  }
  return merged
}

let cancelPendingHistorySave: (() => void) | null = null

function saveHistory(): void {
  const said = (error: unknown) => console.warn('Could not keep the limits history', (error as Error).message)
  cancelPendingHistorySave?.()
  cancelPendingHistorySave = scheduleIdle(() => {
    cancelPendingHistorySave = null
    try {
      historyFile().write(JSON.stringify(get().history)).catch(said)
    } catch (error) {
      said(error)
    }
  })
}

const fresh = (host: string | null): Omit<UsageState, 'history'> => ({
  host,
  report: null,
  reportUnavailable: false,
  reading: false,
  limits: null,
  limitsError: undefined,
  loadingLimits: false,
  credits: null,
  using: null,
})

export const useUsage = create<UsageState>(() => ({ ...fresh(null), history: {} }))
let historyReady: Promise<void> | null = null

const set = useUsage.setState
const get = useUsage.getState

export const limitKey = (host: string | null, p: ProviderUsage, w: UsageWindow): string =>
  `${host ?? ''}/${p.id}/${w.id}`

function ensureHistoryLoaded(): Promise<void> {
  if (!historyReady) {
    historyReady = loadHistory().then((loaded) => {
      if (Object.keys(loaded).length === 0) return
      set((s) => ({ history: mergeHistory(loaded, s.history) }))
    })
  }
  return historyReady
}

function forHost(): string | null {
  void ensureHistoryLoaded()
  const host = useHosts.getState().current
  if (get().host !== host) set(fresh(host))
  return host
}

async function recordLimits(host: string | null, list: ProviderUsage[]): Promise<void> {
  await ensureHistoryLoaded()
  const history: LimitHistory = Object.fromEntries(Object.entries(get().history).map(([k, points]) => [k, [...points]]))
  const now = nowSecs()
  let changed = false
  for (const p of list)
    for (const w of p.windows)
      if (w.used !== undefined)
        changed =
          recordLimit(history, limitKey(host, p, w), now, w.used, w.resetsAt ? rfc3339(w.resetsAt) : null) || changed
  if (!changed) return
  set({ history })
  saveHistory()
}

function keepForWidgets(host: string | null): void {
  if (!host) return
  const { limits, report } = get()
  const hostName = useHosts.getState().hosts.find((h) => h.id === host)?.name ?? ''
  try {
    saveForWidgets({ host, hostName, zh: isZh(), at: nowSecs() }, limits, report)
  } catch (error) {
    console.warn('Could not keep the usage for the widgets', (error as Error).message)
  }
}
async function loadReport(host: string | null): Promise<void> {
  if (get().reading) return
  set({ reading: true })
  try {
    const report = await hostUsage()
    if (get().host === host) {
      set({ report, reportUnavailable: false })
      if (report) keepForWidgets(host)
    }
  } catch (error) {
    if (get().host === host) set(error instanceof UsageUnavailable ? { reportUnavailable: true } : {})
  } finally {
    if (get().host === host) set({ reading: false })
  }
}

async function loadLimits(host: string | null): Promise<void> {
  set({ loadingLimits: true })
  try {
    const list = await planLimits()
    if (get().host !== host) return
    await recordLimits(host, list)
    if (get().host !== host) return
    set({ limits: list, limitsError: undefined })
    keepForWidgets(host)
  } catch (error) {
    if (get().host === host) set({ limits: get().limits ?? [], limitsError: (error as Error).message })
  } finally {
    if (get().host === host) set({ loadingLimits: false })
  }
}

async function loadCredits(host: string | null): Promise<void> {
  try {
    const credits = await resetCredits()
    if (get().host === host) set({ credits })
  } catch {
    if (get().host === host) set({ credits: [] })
  }
}

let lastAt = 0

export function refreshUsage(): void {
  const host = forHost()
  lastAt = Date.now()
  void loadReport(host)
  void loadLimits(host)
  void loadCredits(host)
}

export function refreshIfStale(maxAgeMs = 60_000): void {
  if (Date.now() - lastAt > maxAgeMs || get().host !== useHosts.getState().current) refreshUsage()
}

const WIDGET_MAX_AGE_MS = 15 * 60_000
let widgetSyncStarted = false

export function startWidgetSync(): void {
  if (widgetSyncStarted || !widgetsSupported()) return
  widgetSyncStarted = true
  let unwatch: (() => void) | null = null
  const check = () => {
    const s = useActive.getState()
    if (s.foreground && s.session?.store.getState().conn.status === 'open') refreshIfStale(WIDGET_MAX_AGE_MS)
  }
  const watch = () => {
    unwatch?.()
    const store = useActive.getState().session?.store
    unwatch = store
      ? store.subscribe((now, before) => {
          if (now.conn.status !== before.conn.status) check()
        })
      : null
    check()
  }
  useActive.subscribe((now, before) => {
    if (now.session !== before.session) watch()
    else if (now.foreground && !before.foreground) check()
  })
  watch()
}

export const providerName = (provider: string): string =>
  get().limits?.find((p) => p.id === provider)?.name ??
  session()
    ?.store.getState()
    .providers.find((p) => p.id === provider)?.label ??
  (provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : provider)

export const spendReset = createResetSpender({
  providerName,
  setUsing: (using) => set({ using }),
  request: spendResetCredit,
  notify,
  refresh: refreshUsage,
})
