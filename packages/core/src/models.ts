// An agent's model, thinking level and mode: their names and defaults, from
// what the service's provider snapshot lists.

import type { Agent, Opt, Provider } from './model'

/** A model the provider does not list, by a short name: `claude-opus-5-5` as `Opus 5.5`. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)((?:-\d{1,2})+)/i.exec(id)
  if (!m) return id
  const version = m[2].slice(1).split('-')
  return `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)} ${version.join('.')}`
}

/** A model by name: the provider's label for it, else its short name; the provider's own name when none is set. */
export function modelLabel(provider: Provider | undefined, model: string | undefined): string {
  if (!model) return provider?.label ?? ''
  return provider?.models.find((m) => m.id === model)?.label ?? modelName(model)
}

/** The thinking levels of `model` (its provider's default model's when none). */
export function thinkingOptions(provider: Provider | undefined, model: string | undefined): Opt[] {
  const m =
    (model && provider?.models.find((x) => x.id === model)) ||
    provider?.models.find((x) => x.isDefault) ||
    provider?.models[0]
  return m?.thinking ?? []
}

/** The modes an agent can be in: its own list, else its provider's. */
export const modesOf = (agent: Agent, provider: Provider | undefined): Opt[] =>
  agent.modes.length ? agent.modes : (provider?.modes ?? [])

/** What a new agent on `provider` starts with: its default model, that model's level, its default mode. */
export function defaultsFor(provider: Provider | undefined): {
  provider: string
  model?: string
  thinkingId?: string
  modeId?: string
} {
  if (!provider) return { provider: '' }
  const model = provider.models.find((m) => m.isDefault) ?? provider.models[0]
  return {
    provider: provider.id,
    model: model?.id,
    thinkingId: model?.defaultThinking ?? model?.thinking[0]?.id,
    modeId: provider.defaultMode ?? provider.modes[0]?.id,
  }
}
