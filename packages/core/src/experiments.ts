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

const FAMILY_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  grok: 'Grok Build',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
}

const LEGACY_HABIT_FAMILIES = new Set(['claude', 'codex', 'antigravity', 'gemini'])

interface ResolvedExperiments {
  supportsPromptSuggestions: boolean
  defaultPromptSuggestions: boolean
  supportsBackgroundCompaction: boolean
  supportsHabits: boolean
}

function resolvedExperiments(p: Provider, family: string): ResolvedExperiments {
  const exp = p.capabilities?.experiments
  if (exp) {
    return {
      supportsPromptSuggestions: exp.supportsPromptSuggestions === true,
      defaultPromptSuggestions: exp.defaultPromptSuggestions === true,
      supportsBackgroundCompaction: exp.supportsBackgroundCompaction === true,
      supportsHabits: exp.supportsHabits === true,
    }
  }
  return {
    supportsPromptSuggestions: family === 'claude' || family === 'codex' || family === 'grok',
    defaultPromptSuggestions: family === 'claude',
    supportsBackgroundCompaction: family === 'codex' || family === 'grok',
    supportsHabits: LEGACY_HABIT_FAMILIES.has(family),
  }
}

export interface HabitSettingsValue {
  enabled?: boolean
  provider?: string | null
  model?: string | null
}

export interface Values {
  promptSuggestions?: Partial<Record<string, boolean>>
  backgroundCompaction?: Partial<Record<string, boolean | null>>
  habitSuggestions?: HabitSettingsValue
}

export type Change =
  | { experiment: 'promptSuggestions'; family: string; value: boolean }
  | { experiment: 'backgroundCompaction'; family: string; value: boolean | null }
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
    .filter((p) => providerAvailable(p) && resolvedExperiments(p, providerFamily(p.id, providers)).supportsHabits)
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

function familyEntries(providers: readonly Provider[]): {
  family: string
  label: string
  experiments: ResolvedExperiments
}[] {
  const grouped = new Map<string, Provider[]>()
  for (const p of providers) {
    if (!providerAvailable(p)) continue
    const family = providerFamily(p.id, providers)
    const list = grouped.get(family)
    if (list) list.push(p)
    else grouped.set(family, [p])
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([family, members]) => {
      const canonical = members.find((p) => p.id === family) ?? members[0]
      const declared =
        (canonical.capabilities?.experiments ? canonical : undefined) ??
        members.find((p) => p.capabilities?.experiments)
      return {
        family,
        label: FAMILY_LABELS[family] ?? canonical.label,
        experiments: resolvedExperiments(declared ?? canonical, family),
      }
    })
}

export function experimentRows(providers: readonly Provider[], values: Values) {
  const families = familyEntries(providers)
  const suggestions = families
    .filter((entry) => entry.experiments.supportsPromptSuggestions)
    .map((entry) => ({
      family: entry.family,
      label: entry.label,
      enabled: values.promptSuggestions?.[entry.family] ?? entry.experiments.defaultPromptSuggestions,
    }))
  const compaction = families
    .filter((entry) => entry.experiments.supportsBackgroundCompaction)
    .map((entry) => {
      const override = values.backgroundCompaction?.[entry.family]
      const choice: Compaction = override == null ? 'inherit' : override ? 'on' : 'off'
      return { family: entry.family, label: entry.label, choice }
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
