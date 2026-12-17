// The Usage tab's state: the computer's session-log report, the plan limits
// and reset credits, and a reading of each limit window kept on the phone
// (a file in its documents) for the trend and the forecast. Asked again
// with `refreshUsage`; forgotten when the computer in use changes.

import { File, Paths } from 'expo-file-system'
import { create } from 'zustand'
import { uuid } from '@aries/core/session'
import { session, useActive } from '@/lib/app'
import { useHosts } from '@/lib/hosts'
import { isZh } from '@/lib/i18n'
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
  /** The computer these are of. */
  host: string | null
  /** The session logs' report; `null` until it came (or when there is none). */
  report: Report | null
  /** Whether the computer's Aries can be asked for it at all. */
  reportUnavailable: boolean
  reading: boolean
  /** The plan limits; `null` until the service said. */
  limits: ProviderUsage[] | null
  limitsError?: string
  loadingLimits: boolean
  credits: ResetCredits[] | null
  /** The provider whose reset is being spent. */
  using: string | null
  history: LimitHistory
}

const historyFile = () => new File(Paths.document, 'usage-history.json')

function loadHistory(): LimitHistory {
  try {
    const file = historyFile()
    if (!file.exists) return {}
    const v = JSON.parse(file.textSync()) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as LimitHistory) : {}
  } catch {
    return {}
  }
}

function saveHistory(history: LimitHistory): void {
  const said = (error: unknown) => console.warn('Could not keep the limits history', (error as Error).message)
  try {
    historyFile().write(JSON.stringify(history)).catch(said)
  } catch (error) {
    said(error)
  }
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
let historyRead = false

const set = useUsage.setState
const get = useUsage.getState

/** A window's key in the history: its computer's, its provider's. */
export const limitKey = (host: string | null, p: ProviderUsage, w: UsageWindow): string =>
  `${host ?? ''}/${p.id}/${w.id}`

/** Starts over when the computer in use is another. */
function forHost(): string | null {
  if (!historyRead) {
    historyRead = true
    set({ history: loadHistory() })
  }
  const host = useHosts.getState().current
  if (get().host !== host) set(fresh(host))
  return host
}

function recordLimits(host: string | null, list: ProviderUsage[]): void {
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
  saveHistory(history)
}

/** What the Usage tab has now, kept for the Home Screen widgets. */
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
    recordLimits(host, list)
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
    // No plugin on the service to say: no resets shown.
    if (get().host === host) set({ credits: [] })
  }
}

let lastAt = 0

/** Asks for the report, the limits and the resets again. */
export function refreshUsage(): void {
  const host = forHost()
  lastAt = Date.now()
  void loadReport(host)
  void loadLimits(host)
  void loadCredits(host)
}

/** Asks again when the last time was a while ago, or of another computer (the tab shown again). */
export function refreshIfStale(maxAgeMs = 60_000): void {
  if (Date.now() - lastAt > maxAgeMs || get().host !== useHosts.getState().current) refreshUsage()
}

/** How old the widgets' usage may get while the app is open and connected before it is asked again. */
const WIDGET_MAX_AGE_MS = 15 * 60_000
let widgetSyncStarted = false

/**
 * Keeps the Home Screen widgets' usage fresh while the app is open: asked
 * again when the app comes to the front connected, or connects, and has not
 * asked for a while (the Usage tab asks on its own when shown).
 */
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

/** The attempts' names by provider and credit: a retry after no answer is the same attempt, not a second credit. */
const attempts = new Map<string, string>()

export const providerName = (provider: string): string =>
  get().limits?.find((p) => p.id === provider)?.name ??
  session()
    ?.store.getState()
    .providers.find((p) => p.id === provider)?.label ??
  (provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : provider)

/** Spends one of `provider`'s reset credits (asked first by the screen); says how it went. */
export async function spendReset(provider: string, creditId?: string): Promise<void> {
  const name = providerName(provider)
  const key = `${provider}\u0000${creditId ?? ''}`
  const requestId = attempts.get(key) ?? uuid().replaceAll('-', '')
  attempts.set(key, requestId)
  set({ using: provider })
  try {
    const outcome = await spendResetCredit(provider, requestId, creditId)
    for (const k of [...attempts.keys()]) if (k.startsWith(`${provider}\u0000`)) attempts.delete(k)
    // English, as `notify` takes it: it translates.
    notify(
      outcome === 'reset'
        ? `${name} limits reset`
        : outcome === 'nothing_to_reset'
          ? `${name} has nothing to reset right now; no credit was used`
          : outcome === 'already_redeemed'
            ? `That ${name} reset was already used`
            : outcome === 'no_credit'
              ? `${name} has no reset credits left`
              : `${name} answered: ${outcome}`,
    )
    // The service may still report the reading from before for a moment: once more a little later.
    refreshUsage()
    setTimeout(refreshUsage, 3000)
  } catch (error) {
    const e = (error as Error).message
    if (!/could not confirm|did not answer|timed out/.test(e)) attempts.delete(key)
    notify(`Could not use the reset: ${e}`, 'error')
  } finally {
    set({ using: null })
  }
}
