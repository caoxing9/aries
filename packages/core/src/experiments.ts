// Host experiments are independent of account configuration. Provider-backed
// settings apply to all accounts of the same CLI family; product experiments
// apply across all agents on the host.
import { createStore } from 'zustand/vanilla'
import type { ServiceClient } from './client'
import { type HabitSuggestion, type Model, providerAvailable, providerFamily, type Provider } from './model'

export const experimentsAbout =
  'Try new features in Aries and its coding agents. Changes apply to all devices connected to this host.'
export const suggestionsAbout = 'Predict your next message based on the conversation. Predictions may use extra tokens.'
export const habitSuggestionsAbout =
  'Let an AI model learn your recurring workflow habits from past chats and suggest context-aware next steps above the composer. May use extra tokens.'
export const habitModelHint = 'A small, fast model works best and uses fewer tokens.'
export const compactionAbout =
  'Prepare a summary while the agent works to reduce waiting in long conversations. Changes apply the next time a session starts or resumes.'
export const compactionOptions = [
  { id: 'inherit', label: 'Follow provider' },
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' },
] as const
type Compaction = (typeof compactionOptions)[number]['id']
const labels = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' }
type Family = keyof typeof labels
type CompactionFamily = 'codex' | 'grok'
const HABIT_FAMILIES = new Set(['claude', 'codex', 'antigravity', 'gemini'])

export interface HabitSettingsValue {
  enabled?: boolean
  provider?: string | null
  model?: string | null
}

export interface Values {
  promptSuggestions?: Partial<Record<Family, boolean>>
  backgroundCompaction?: Partial<Record<CompactionFamily, boolean | null>>
  habitSuggestions?: HabitSettingsValue
}

export type Change =
  | { experiment: 'promptSuggestions'; family: Family; value: boolean }
  | { experiment: 'backgroundCompaction'; family: CompactionFamily; value: boolean | null }
  | { experiment: 'habitSuggestions'; field: 'enabled'; value: boolean }
  | { experiment: 'habitSuggestions'; field: 'model'; value: { provider: string; model?: string } | null }

export interface HabitModelGroup {
  providerId: string
  providerLabel: string
  family: string
  models: Model[]
}

export function habitRows(providers: readonly Provider[], values: Values) {
  const groups: HabitModelGroup[] = providers
    .filter((p) => providerAvailable(p) && HABIT_FAMILIES.has(providerFamily(p.id, providers)))
    .map((p) => ({
      providerId: p.id,
      providerLabel: p.label,
      family: providerFamily(p.id, providers),
      models: p.models.filter((m) => p.id !== 'claude' || !m.id.includes('/')),
    }))
  const raw = values.habitSuggestions
  const provider = typeof raw?.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : null
  const model = typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : null
  return {
    available: groups.length > 0,
    enabled: raw?.enabled === true,
    provider,
    model,
    groups,
  }
}

export function experimentRows(providers: readonly Provider[], values: Values) {
  const available = new Set(providers.filter(providerAvailable).map((p) => providerFamily(p.id, providers)))
  const suggestions = (['claude', 'codex', 'grok'] as const)
    .filter((family) => available.has(family))
    .map((family) => ({
      family,
      label: labels[family],
      enabled: values.promptSuggestions?.[family] ?? family === 'claude',
    }))
  const compaction = (['codex', 'grok'] as const)
    .filter((family) => available.has(family))
    .map((family) => {
      const override = values.backgroundCompaction?.[family]
      const choice: Compaction = override == null ? 'inherit' : override ? 'on' : 'off'
      return { family, label: labels[family], choice }
    })
  const habits = habitRows(providers, values)
  return { suggestions, compaction, habits }
}

export function compactionValue(choice: Compaction): boolean | null {
  return choice === 'inherit' ? null : choice === 'on'
}

function normalizePrompt(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}]+/gu, '')
}

/** Drops habit suggestions that duplicate the provider's inline input prediction. */
export function visibleHabitSuggestions(
  suggestions: readonly HabitSuggestion[] | undefined,
  promptSuggestion: string | undefined,
): HabitSuggestion[] {
  if (!suggestions?.length) return []
  const pred = promptSuggestion ? normalizePrompt(promptSuggestion) : ''
  if (!pred) return [...suggestions]
  return suggestions.filter((item) => {
    const key = normalizePrompt(item.prompt)
    return !!key && key !== pred && !key.includes(pred) && !pred.includes(key)
  })
}

interface State {
  values?: Values
  error?: string
  saving: boolean
}

/** Keep the two settings screens in sync without transferring the host's
 * provider credentials. Re-read on reconnect and discard late replies. */
export function experimentSettings(client: Pick<ServiceClient, 'onEvent' | 'onState' | 'request'>) {
  const store = createStore<State>(() => ({ saving: false }))
  let revision = 0
  const receive = (payload: Record<string, unknown>) => {
    store.setState({ values: (payload.experiments ?? {}) as Values, error: undefined })
  }
  async function request(change?: Change) {
    const current = ++revision
    store.setState({ saving: !!change, error: undefined })
    try {
      const reply = await client.request(change ? 'experiments.set.request' : 'experiments.get.request', change)
      if (current === revision) receive(reply)
    } catch (error) {
      if (current === revision) store.setState({ error: (error as Error).message })
    } finally {
      if (current === revision) store.setState({ saving: false })
    }
  }
  return {
    store,
    connect() {
      const off = client.onEvent((event, payload) => {
        if (event !== 'experiments_update') return
        // A push can overtake a read in flight when the page opens.
        if (!store.getState().saving) revision++
        receive(payload)
      })
      const unwatch = client.onState((state) => {
        if (state.status === 'open') void request()
        else {
          revision++
          store.setState({ values: undefined, saving: false, error: 'Not connected to the service' })
        }
      })
      return () => {
        revision++
        off()
        unwatch()
      }
    },
    refresh: () => void request(),
    set: (change: Change) => void request(change),
  }
}

export interface LearnedHabit {
  id: string
  summary: string
  scope?: string | null
  createdAt: number
  updatedAt: number
}

export interface HabitStoreState {
  habits: LearnedHabit[]
  analyzing: boolean
  lastAnalyzedAt: number | null
  lastError: string | null
  loading: boolean
  busyId: string | null
  error?: string
}

function parseHabits(
  payload: Record<string, unknown>,
): Pick<HabitStoreState, 'habits' | 'analyzing' | 'lastAnalyzedAt' | 'lastError'> {
  const raw = Array.isArray(payload.habits) ? payload.habits : []
  const habits: LearnedHabit[] = raw
    .map((item): LearnedHabit | null => {
      if (!item || typeof item !== 'object') return null
      const rec = item as Record<string, unknown>
      const id = typeof rec.id === 'string' ? rec.id : ''
      const summary = typeof rec.summary === 'string' ? rec.summary : ''
      if (!id || !summary) return null
      return {
        id,
        summary,
        scope: typeof rec.scope === 'string' ? rec.scope : null,
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
      }
    })
    .filter((x): x is LearnedHabit => !!x)
  return {
    habits,
    analyzing: payload.analyzing === true,
    lastAnalyzedAt: typeof payload.lastAnalyzedAt === 'number' ? payload.lastAnalyzedAt : null,
    lastError: typeof payload.lastError === 'string' ? payload.lastError : null,
  }
}

/** Keeps the learned habits list synced across devices via `habits/*` RPCs and `habits_update`. */
export function habitListStore(client: Pick<ServiceClient, 'onEvent' | 'onState' | 'request'>) {
  const store = createStore<HabitStoreState>(() => ({
    habits: [],
    analyzing: false,
    lastAnalyzedAt: null,
    lastError: null,
    loading: false,
    busyId: null,
  }))
  let revision = 0
  const apply = (payload: Record<string, unknown>) => {
    store.setState({ ...parseHabits(payload), loading: false, error: undefined })
  }
  async function load() {
    const current = ++revision
    store.setState({ loading: true, error: undefined })
    try {
      const reply = await client.request('habits/list')
      if (current === revision) apply(reply)
    } catch (error) {
      if (current === revision) store.setState({ loading: false, error: (error as Error).message })
    }
  }
  async function analyze() {
    const current = ++revision
    store.setState({ analyzing: true, error: undefined })
    try {
      const reply = await client.request('habits/analyze')
      if (current === revision) apply(reply)
    } catch (error) {
      if (current === revision) store.setState({ analyzing: false, error: (error as Error).message })
    }
  }
  async function remove(id: string) {
    const current = ++revision
    store.setState({ busyId: id, error: undefined })
    try {
      const reply = await client.request('habits/delete', { id })
      if (current === revision) apply(reply)
    } catch (error) {
      if (current === revision) store.setState({ error: (error as Error).message })
    } finally {
      if (current === revision) store.setState({ busyId: null })
    }
  }
  return {
    store,
    connect() {
      const off = client.onEvent((event, payload) => {
        if (event !== 'habits_update') return
        revision++
        apply(payload)
      })
      const unwatch = client.onState((state) => {
        if (state.status === 'open') void load()
      })
      return () => {
        revision++
        off()
        unwatch()
      }
    },
    refresh: () => void load(),
    analyze: () => void analyze(),
    remove: (id: string) => void remove(id),
  }
}
