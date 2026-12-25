import { type Agent, type Model, type Opt, type Provider, providerFamily } from './model'

export function modelName(id: string): string {
  const m = /^claude-([a-z]+)((?:-\d{1,2})+)/i.exec(id)
  if (!m) return id
  const version = m[2].slice(1).split('-')
  return `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)} ${version.join('.')}`
}

export function modelLabel(provider: Provider | undefined, model: string | undefined): string {
  if (!model) return provider?.label ?? ''
  return provider?.models.find((m) => m.id === model)?.label ?? modelName(model)
}

export function thinkingOptions(provider: Provider | undefined, model: string | undefined): Opt[] {
  const m =
    (model && provider?.models.find((x) => x.id === model)) ||
    provider?.models.find((x) => x.isDefault) ||
    provider?.models[0]
  return m?.thinking ?? []
}

export const modesOf = (agent: Agent, provider: Provider | undefined): Opt[] =>
  agent.modes.length ? agent.modes : (provider?.modes ?? [])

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

const CLAUDE_ALIASES: Model[] = [
  { id: 'opus', label: 'Opus', description: '', isDefault: false, thinking: [] },
  { id: 'sonnet', label: 'Sonnet', description: '', isDefault: false, thinking: [] },
  { id: 'haiku', label: 'Haiku', description: '', isDefault: false, thinking: [] },
]

export function pickableModels(provider: Provider | undefined, current?: string): Model[] {
  if (!provider) return []
  const listed = provider.models.length
    ? provider.models
    : providerFamily(provider.id, [provider]) === 'claude'
      ? CLAUDE_ALIASES
      : []
  if (!current || listed.some((m) => m.id === current)) return listed
  return [{ id: current, label: modelName(current), description: '', isDefault: false, thinking: [] }, ...listed]
}
