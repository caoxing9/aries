// The agent's controls the composer shows:
// the open agent's, changed in place, or a new agent's, filling its
// choice. Its provider and model, thinking, mode and features; the models
// the agents keep on this computer; the stars, hidden models and order of
// the picker.

import { useEffect } from 'react'
import { create } from 'zustand'
import { t } from '@/i18n'
import { type Agent, type Feature, featuresOf, type Opt, type Provider } from '@aries/core/model'
import { client, type NewAgentChoice, notify, upsertAgent, useApp } from '@/store/app'
import { type DefaultPermission, updateSettings, useSettings } from '@/store/settings'
import type { LocalModel } from '../../../../shared/models'
import { onThisMac } from './attach'

export interface Controls {
  live: boolean
  provider: string
  model?: string
  thinking?: string
  mode?: string
  /** The live agent's modes (they can differ from the provider's list). */
  modes: Opt[]
  features: Feature[]
}

export interface ControlTarget {
  controls: Controls
  /** A draft's agent and its model, in one change (the model, else the agent's default). */
  setProvider(provider: string, model?: string): void
  setModel(model: string): void
  setThinking(id: string): void
  setMode(id: string): void
  setFeature(id: string, value: boolean | string): void
  /** Another provider's model in a live conversation: continues there. */
  continueIn?(provider: string, model: string): void
}

// ---------------------------------------------------------------------------
// The models agents keep on this computer

interface LocalState {
  models: Record<string, LocalModel[] | null>
  codexCatalog: string | null
}

export const useLocal = create<LocalState>(() => ({ models: {}, codexCatalog: null }))
let modelRead = 0

/** Reads the agents' own model lists again (a provider switcher may have rewritten them). */
export function loadLocalModels(): void {
  const read = ++modelRead
  const api = window.aries?.composer
  if (!api || !onThisMac()) return
  for (const provider of ['claude', 'codex']) {
    api
      .localModels(provider)
      .then((list) => {
        if (read === modelRead) useLocal.setState((state) => ({ models: { ...state.models, [provider]: list } }))
      })
      .catch(() => {})
  }
  api
    .codexCatalogClient()
    .then((version) => {
      if (read === modelRead) useLocal.setState({ codexCatalog: version })
    })
    .catch(() => {})
}

/** A model picker opened: its lists read again, and the service has the CLIs fetch theirs where they are old. */
export function freshenModels(): void {
  loadLocalModels()
  // Newer models come as a `providers_snapshot_update`. A service from before this knows no such request.
  client.request('provider.models.freshen.request').catch(() => {})
}

/** `provider`'s models as the agent itself lists them, while the service is this Mac's. */
export function localModels(provider: string, local = useLocal.getState().models): LocalModel[] | null {
  if (!onThisMac()) return null
  return local[provider] ?? null
}

/** The levels of `model`: the agent's own list's, else the service's. */
export function thinkingOptions(
  provider: Provider | undefined,
  model: string | undefined,
  local = useLocal.getState().models,
): Opt[] {
  const own = model ? localModels(provider?.id ?? '', local)?.find((m) => m.id === model) : undefined
  if (own?.thinking.length)
    return own.thinking.map(([id, label]) => ({ id, label, description: own.thinkingNotes?.[id] ?? '' }))
  const m =
    (model && provider?.models.find((x) => x.id === model)) ||
    provider?.models.find((x) => x.isDefault) ||
    provider?.models[0]
  return m?.thinking ?? []
}

/** The speeds `model` takes beyond the standard one (Codex's Fast, Ultrafast), with its own line on each. */
export function speedOptions(
  provider: Provider | undefined,
  model: string | undefined,
  local = useLocal.getState().models,
): Opt[] {
  const own = model ? localModels(provider?.id ?? '', local)?.find((m) => m.id === model) : undefined
  if (own) return (own.speeds ?? []).map(([id, label, description]) => ({ id, label, description }))
  const m =
    (model && provider?.models.find((x) => x.id === model)) ||
    provider?.models.find((x) => x.isDefault) ||
    provider?.models[0]
  return m?.speeds ?? []
}

/** The speed a model goes at for a chosen one: one it lacks comes down to Fast where it has that, else Standard (as the service says it). */
export function speedFor(chosen: unknown, speeds: Opt[]): string {
  if (typeof chosen !== 'string' || chosen === 'default' || !speeds.length) return 'default'
  if (speeds.some((s) => s.id === chosen)) return chosen
  return speeds.some((s) => s.id === 'priority') ? 'priority' : 'default'
}

/** The level an agent uses when none is picked. */
export function defaultThinking(
  provider: Provider | undefined,
  model: string | undefined,
  local = useLocal.getState().models,
): string | undefined {
  if (!model) return undefined
  const own = localModels(provider?.id ?? '', local)?.find((m) => m.id === model)
  if (own?.defaultThinking) return own.defaultThinking
  return provider?.models.find((m) => m.id === model)?.defaultThinking
}

/** A model the provider does not list by a short name: `claude-opus-5-5` as `Opus 5.5`. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)((?:-\d{1,2})+)/i.exec(id)
  if (!m) return id
  const version = m[2].slice(1).split('-')
  return `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)} ${version.join('.')}`
}

/** The model in use, by name. */
export function modelLabel(c: Controls, provider: Provider | undefined, local = useLocal.getState().models): string {
  if (!c.model) return provider?.label ?? ''
  return (
    localModels(c.provider, local)?.find((m) => m.id === c.model)?.name ??
    provider?.models.find((m) => m.id === c.model)?.label ??
    modelName(c.model)
  )
}

// ---------------------------------------------------------------------------
// Refused models

/** The `provider/` prefixes of models a gateway serves from a subscription signed in to another client. */
export const SUBSCRIPTION_PREFIXES = [
  'claude',
  'codex',
  'copilot',
  'devin',
  'grok',
  'cursor',
  'gemini',
  'antigravity',
  'qoder',
]

/** A Claude model through a subscription: not allowed (Anthropic counts it as another client's use). */
export function forbiddenModel(id: string, label: string): boolean {
  const at = id.indexOf('/')
  if (at < 0) return false
  const prefix = id.slice(0, at)
  if (!SUBSCRIPTION_PREFIXES.includes(prefix)) return false
  const claude = (s: string) => {
    const l = s.toLowerCase()
    return l.includes('claude') || l.split(/[^a-z0-9]+/).some((w) => ['opus', 'sonnet', 'haiku', 'fable'].includes(w))
  }
  return prefix === 'claude' || claude(id.slice(at + 1)) || claude(label)
}

function refused(provider: Provider | undefined, model: string): boolean {
  const label = provider?.models.find((m) => m.id === model)?.label ?? ''
  if (!forbiddenModel(model, label)) return false
  notify(
    t("Claude models run only in Claude Code, on your own Claude account: not through another client's subscription"),
  )
  return true
}

// ---------------------------------------------------------------------------
// The stars, hidden models and their order

export function toggleFavoriteModel(key: string): void {
  const list = useSettings.getState().favoriteModels ?? []
  updateSettings({ favoriteModels: list.includes(key) ? list.filter((k) => k !== key) : [...list, key] })
}

// ---------------------------------------------------------------------------
// A live agent's controls, changed in place (shown at once; its update confirms)

function patchAgent(agentId: string, patch: Partial<Agent>): void {
  const agent = useApp.getState().agents[agentId]
  if (agent) upsertAgent({ ...agent, ...patch })
}

const failed = (what: string) => (error: unknown) => notify(`${t(what)}: ${(error as Error).message}`, 'error')

export function liveTarget(
  agent: Agent,
  provider: Provider | undefined,
  continueIn: (provider: string, model: string) => void,
): ControlTarget {
  const modes = agent.modes.length ? agent.modes : (provider?.modes ?? [])
  return {
    controls: {
      live: true,
      provider: agent.provider,
      model: agent.model,
      thinking: agent.thinkingId,
      mode: agent.modeId,
      modes,
      features: agent.features ?? [],
    },
    setProvider: () => {},
    setModel: (model) => {
      if (refused(provider, model)) return
      const changed = agent.model && agent.model !== model
      patchAgent(agent.id, { model })
      client
        .request('set_agent_model_request', { agentId: agent.id, modelId: model })
        .then(() => {
          if (changed && (agent.contextUsed ?? 0) > 20_000) {
            notify(t('Model changed · prompt cache may reset on the next turn'))
          }
        })
        .catch(failed('Could not change the model'))
    },
    setThinking: (id) => {
      patchAgent(agent.id, { thinkingId: id })
      client
        .request('set_agent_thinking_request', { agentId: agent.id, thinkingOptionId: id })
        .catch(failed('Could not change the thinking level'))
    },
    setMode: (id) => {
      patchAgent(agent.id, { modeId: id })
      client
        .request('set_agent_mode_request', { agentId: agent.id, modeId: id })
        .catch(failed('Could not change the mode'))
    },
    setFeature: (id, value) => {
      patchAgent(agent.id, { features: (agent.features ?? []).map((f) => (f.id === id ? { ...f, value } : f)) })
      client
        .request('set_agent_feature_request', { agentId: agent.id, featureId: id, value })
        .catch(failed('Could not change the setting'))
    },
    continueIn,
  }
}

// ---------------------------------------------------------------------------
// A new agent's choice

/** Maps a cross-provider default permission preference to `provider`'s closest native mode id. */
export function resolveDefaultMode(
  provider: Provider | undefined,
  pref: DefaultPermission = 'default',
): string | undefined {
  if (!provider) return undefined
  const fallback = provider.defaultMode ?? provider.modes[0]?.id
  if (pref === 'default' || !provider.modes.length) return fallback
  const has = (id: string) => provider.modes.some((m) => m.id === id)
  const pick = (candidates: string[]) => candidates.find(has)
  switch (pref) {
    case 'ask':
      return pick(['default', 'read-only']) ?? fallback
    case 'edits':
      return pick(['acceptEdits', 'autoEdit', 'auto']) ?? fallback
    case 'plan':
      return pick(['plan', 'read-only']) ?? fallback
    case 'auto':
      // Codex names its classifier-reviewed mode `auto-review` (while `auto` is Default Permissions).
      return pick(['auto-review', 'auto', 'autoEdit']) ?? fallback
    case 'full':
      return (
        pick(['bypassPermissions', 'full-access', 'yolo']) ??
        provider.modes.find((m) => fullAccess(m.id))?.id ??
        fallback
      )
  }
}

/** A provider's defaults: its configured default model (one allowed), that model's level, its default mode. */
export function choiceFor(provider: Provider | undefined): NewAgentChoice {
  if (!provider) return { provider: '' }
  const local = localModels(provider.id)
  const configured = provider.defaultModel
  if (configured) {
    const localMatch = local?.find((m) => m.id === configured && !forbiddenModel(m.id, m.name))
    const serviceMatch = provider.models.find((m) => m.id === configured && !forbiddenModel(m.id, m.label))
    if (localMatch || serviceMatch) {
      const levels = thinkingOptions(provider, configured)
      const think =
        provider.defaultThinking && (!levels.length || levels.some((l) => l.id === provider.defaultThinking))
          ? provider.defaultThinking
          : (defaultThinking(provider, configured) ?? levels[0]?.id)
      return {
        provider: provider.id,
        model: configured,
        thinkingId: think,
        modeId: resolveDefaultMode(provider, useSettings.getState().defaultPermission),
      }
    }
  }
  const model =
    provider.models.find((m) => m.isDefault && !forbiddenModel(m.id, m.label)) ??
    provider.models.find((m) => !forbiddenModel(m.id, m.label))
  return {
    provider: provider.id,
    model: model?.id,
    thinkingId: model?.defaultThinking ?? model?.thinking[0]?.id,
    modeId: resolveDefaultMode(provider, useSettings.getState().defaultPermission),
  }
}

/** The features a draft would have, by provider and folder (`list_provider_features_request`). */
interface DraftFeatures {
  /** By `provider|cwd|model|mode`. */
  lists: Record<string, Feature[]>
}

const useDraftFeatureStore = create<DraftFeatures>(() => ({ lists: {} }))

const featuresKey = (c: NewAgentChoice, cwd?: string) => `${c.provider}|${cwd ?? ''}|${c.model ?? ''}|${c.modeId ?? ''}`

/** A draft's features, asked for once per provider, folder, model and mode. */
export function useDraftFeatureList(choice: NewAgentChoice, cwd?: string): Feature[] {
  const key = featuresKey(choice, cwd)
  const list = useDraftFeatureStore((s) => s.lists[key])
  useEffect(() => {
    if (!choice.provider || !cwd || list) return
    useDraftFeatureStore.setState((s) => ({ lists: { ...s.lists, [key]: [] } }))
    const draftConfig: Record<string, unknown> = { provider: choice.provider, cwd }
    if (choice.model) draftConfig.model = choice.model
    if (choice.modeId) draftConfig.modeId = choice.modeId
    client
      .request('list_provider_features_request', { draftConfig })
      .then((p) => useDraftFeatureStore.setState((s) => ({ lists: { ...s.lists, [key]: featuresOf(p) } })))
      .catch(() => {})
  }, [key, choice.provider, choice.model, choice.modeId, cwd, list])
  return list ?? NO_FEATURES
}

const NO_FEATURES: Feature[] = []

export function draftTarget(
  value: NewAgentChoice,
  onChange: (v: NewAgentChoice) => void,
  providers: Provider[],
  features: Feature[],
): ControlTarget {
  const provider = providers.find((p) => p.id === value.provider)
  const shown = features.map((f) =>
    value.features && f.id in value.features ? { ...f, value: value.features[f.id] as boolean | string } : f,
  )
  // `base` with `model`: the levels its agent's own list knows, else the service's.
  const withModel = (base: NewAgentChoice, model: string): NewAgentChoice | null => {
    const p = providers.find((x) => x.id === base.provider)
    if (refused(p, model)) return null
    const levels = thinkingOptions(p, model)
    const keep = levels.some((l) => l.id === base.thinkingId)
    return { ...base, model, thinkingId: keep ? base.thinkingId : (defaultThinking(p, model) ?? levels[0]?.id) }
  }
  return {
    controls: {
      live: false,
      provider: value.provider,
      model: value.model,
      thinking: value.thinkingId,
      mode: value.modeId,
      modes: provider?.modes ?? [],
      features: shown,
    },
    // One change: a model set after the agent from this (stale) `value` would put the old agent back.
    setProvider: (id, model) => {
      const base = choiceFor(providers.find((p) => p.id === id))
      onChange((model && withModel(base, model)) || base)
    },
    setModel: (model) => {
      const next = withModel(value, model)
      if (next) onChange(next)
    },
    setThinking: (id) => onChange({ ...value, thinkingId: id }),
    setMode: (id) => onChange({ ...value, modeId: id }),
    setFeature: (id, v) => onChange({ ...value, features: { ...value.features, [id]: v } }),
  }
}

/** Whether a mode lets the agent do anything without asking (Claude Code's Bypass, Codex's Full Access). */
export function fullAccess(id: string): boolean {
  const l = id.toLowerCase()
  return l.includes('bypass') || l.includes('full') || l.includes('yolo') || l.includes('dangerous')
}

/** Whether a feature is the agent's speed (Claude's fast mode, Codex's service tier). */
export const isSpeed = (id: string): boolean =>
  ['fast_mode', 'fastMode', 'fast', 'service_tier', 'serviceTier'].includes(id)
