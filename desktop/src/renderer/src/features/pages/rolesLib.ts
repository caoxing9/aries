import {
  type AgentRole,
  type Model,
  type Opt,
  type Provider,
  providerAvailable,
  providerDefaultModel,
} from '@aries/core/model'
import { choiceFor, defaultThinking, forbiddenModel, thinkingOptions } from '../composer/controls'

type Json = Record<string, unknown>

export interface RoleDraft {
  name: string
  icon: string
  provider: string
  model: string
  modeId: string
  thinkingOptionId: string
  description: string
  instructions: string
}

export interface RoleSummary {
  provider?: Provider
  providerLabel: string
  providerReady: boolean
  modelLabel: string
  modelUnknown: boolean
  thinkingLabel?: string
  thinkingExplicit: boolean
  modeLabel?: string
  modeIdEffective?: string
  modeExplicit: boolean
}

export const ROLE_NAME_RE = /^[\p{L}\p{N}_-]+$/u

export const ROLE_EMOJIS = [
  '🤖',
  '🔍',
  '🛡️',
  '🧠',
  '🛠️',
  '✨',
  '📝',
  '🧪',
  '🎨',
  '⚡',
  '🧭',
  '📦',
  '🐛',
  '📐',
  '🪼',
  '🦉',
]

export function selectableModelsForRole(provider: Provider | undefined): Model[] {
  if (!provider) return []
  return provider.models.filter(
    (m) => (provider.id !== 'claude' || !m.id.includes('/')) && !forbiddenModel(m.id, m.label),
  )
}

export function roleThinkingOptions(provider: Provider | undefined, modelId: string): Opt[] {
  if (!provider) return []
  if (modelId) {
    const exact = provider.models.find((m) => m.id === modelId)
    return exact ? exact.thinking : []
  }
  const def = providerDefaultModel(provider)
  return thinkingOptions(provider, def?.id)
}

export function defaultRoleThinking(provider: Provider | undefined, modelId: string): string | undefined {
  if (!provider) return undefined
  const opts = roleThinkingOptions(provider, modelId)
  if (!opts.length) return undefined
  const resolvedId = modelId || providerDefaultModel(provider)?.id
  if (!modelId && provider.defaultThinking && opts.some((o) => o.id === provider.defaultThinking)) {
    return provider.defaultThinking
  }
  return defaultThinking(provider, resolvedId) ?? opts[0]?.id
}

export function defaultRoleMode(provider: Provider | undefined): string | undefined {
  if (!provider?.modes.length) return undefined
  if (provider.defaultMode && provider.modes.some((m) => m.id === provider.defaultMode)) return provider.defaultMode
  return provider.modes[0]?.id
}

function defaultsFromProvider(
  provider: Provider | undefined,
): Pick<RoleDraft, 'provider' | 'model' | 'modeId' | 'thinkingOptionId'> {
  if (!provider) return { provider: '', model: '', modeId: '', thinkingOptionId: '' }
  const base = choiceFor(provider)
  const models = selectableModelsForRole(provider)
  const model = base.model && models.some((m) => m.id === base.model) ? base.model : (models[0]?.id ?? '')
  const modes = provider.modes
  const modeId =
    base.modeId && modes.some((m) => m.id === base.modeId) ? base.modeId : (defaultRoleMode(provider) ?? '')
  const levels = roleThinkingOptions(provider, model)
  const thinkingOptionId =
    base.thinkingId && levels.some((o) => o.id === base.thinkingId)
      ? base.thinkingId
      : (defaultRoleThinking(provider, model) ?? '')
  return { provider: provider.id, model, modeId, thinkingOptionId }
}

export function draftForNewRole(providers: readonly Provider[]): RoleDraft {
  const first = providers.filter(providerAvailable)[0]
  return {
    name: '',
    icon: '',
    ...defaultsFromProvider(first),
    description: '',
    instructions: '',
  }
}

export function draftForExistingRole(role: AgentRole): RoleDraft {
  return {
    name: role.name,
    icon: role.icon ?? '',
    provider: role.provider,
    model: role.model ?? '',
    modeId: role.modeId ?? '',
    thinkingOptionId: role.thinkingOptionId ?? '',
    description: role.description ?? '',
    instructions: role.instructions ?? '',
  }
}

export function switchRoleProvider(
  draft: RoleDraft,
  nextProviderId: string,
  providers: readonly Provider[],
): RoleDraft {
  const next = providers.find((p) => p.id === nextProviderId)
  if (!next) {
    return { ...draft, provider: nextProviderId, model: '', modeId: '', thinkingOptionId: '' }
  }
  return { ...draft, ...defaultsFromProvider(next) }
}

export function switchRoleModel(draft: RoleDraft, nextModelId: string, provider: Provider | undefined): RoleDraft {
  const prevLevels = roleThinkingOptions(provider, draft.model)
  const nextLevels = roleThinkingOptions(provider, nextModelId)
  if (!nextLevels.length) {
    return { ...draft, model: nextModelId, thinkingOptionId: '' }
  }
  if (draft.thinkingOptionId && nextLevels.some((o) => o.id === draft.thinkingOptionId)) {
    return { ...draft, model: nextModelId }
  }
  if (!draft.thinkingOptionId && prevLevels.length > 0) {
    return { ...draft, model: nextModelId, thinkingOptionId: '' }
  }
  return {
    ...draft,
    model: nextModelId,
    thinkingOptionId: defaultRoleThinking(provider, nextModelId) ?? nextLevels[0]?.id ?? '',
  }
}

export function takenRoleNames(
  roles: readonly AgentRole[],
  providers: readonly Provider[],
  config: Json | null,
  excludeRoleId?: string,
): Set<string> {
  const names = new Set<string>()
  for (const role of roles) {
    if (role.id === excludeRoleId) continue
    const n = role.name.trim().toLowerCase()
    if (n) names.add(n)
  }
  for (const p of providers) {
    names.add(p.id.toLowerCase())
    const lbl = p.label.trim().toLowerCase()
    if (lbl) names.add(lbl)
  }
  const configured = config?.providers
  if (configured && typeof configured === 'object' && !Array.isArray(configured)) {
    for (const [id, raw] of Object.entries(configured as Json)) {
      names.add(id.toLowerCase())
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const label = (raw as Json).label
        if (typeof label === 'string' && label.trim()) names.add(label.trim().toLowerCase())
      }
    }
  }
  return names
}

export function roleNameProblem(rawName: string, taken: ReadonlySet<string>): string | null {
  const name = rawName.trim()
  if (!name) return 'Enter a role name'
  if (!ROLE_NAME_RE.test(name)) return 'Use letters, numbers, hyphens or underscores in the role name'
  if (taken.has(name.toLowerCase())) return 'This name is already used by a role or provider'
  return null
}

export function roleFromDraft(
  draft: RoleDraft,
  existingId: string | undefined,
  provider: Provider | undefined,
): AgentRole {
  const role: AgentRole = {
    id: existingId ?? crypto.randomUUID(),
    name: draft.name.trim(),
    provider: draft.provider,
  }
  const icon = draft.icon.trim()
  if (icon) role.icon = icon
  const description = draft.description.trim()
  if (description) role.description = description
  const instructions = draft.instructions.trim()
  if (instructions) role.instructions = instructions
  const ready = !!provider && providerAvailable(provider)
  const model = draft.model.trim()
  if (model && (!ready || provider.models.length > 0)) role.model = model
  const modeId = draft.modeId.trim()
  if (modeId && (!ready || provider.modes.length > 0)) role.modeId = modeId
  const thinkingOptionId = draft.thinkingOptionId.trim()
  if (thinkingOptionId) {
    const opts = roleThinkingOptions(provider, model)
    if (!ready || opts.some((o) => o.id === thinkingOptionId)) {
      role.thinkingOptionId = thinkingOptionId
    }
  }
  return role
}

export function roleSummaryParts(
  role: AgentRole,
  providers: readonly Provider[],
  translate: (en: string) => string,
  format: (en: string, ...args: (string | number)[]) => string,
): RoleSummary {
  const provider = providers.find((p) => p.id === role.provider)
  const providerLabel = provider?.label ?? role.provider
  const providerReady = !!provider && providerAvailable(provider)
  const defModel = providerDefaultModel(provider)
  const matchedModel = role.model ? provider?.models.find((m) => m.id === role.model) : undefined
  const modelUnknown = !!role.model && !!provider && !matchedModel
  const modelLabel = role.model
    ? (matchedModel?.label ?? role.model)
    : defModel
      ? format('Default ({})', defModel.label)
      : translate('Provider default')

  const thinkingOpts = roleThinkingOptions(provider, role.model ?? '')
  let thinkingLabel: string | undefined
  let thinkingExplicit = false
  if (role.thinkingOptionId) {
    const matched = thinkingOpts.find((o) => o.id === role.thinkingOptionId)
    thinkingLabel = translate(matched?.label ?? role.thinkingOptionId)
    thinkingExplicit = true
  } else if (thinkingOpts.length > 0) {
    const defId = defaultRoleThinking(provider, role.model ?? '')
    const defOpt = thinkingOpts.find((o) => o.id === defId)
    if (defOpt) thinkingLabel = format('Default ({})', translate(defOpt.label))
  }

  let modeLabel: string | undefined
  let modeExplicit = false
  const defModeId = defaultRoleMode(provider)
  if (role.modeId) {
    const matched = provider?.modes.find((m) => m.id === role.modeId)
    modeLabel = matched ? translate(matched.label) : role.modeId
    modeExplicit = true
  } else if (defModeId) {
    const defOpt = provider?.modes.find((m) => m.id === defModeId)
    if (defOpt) modeLabel = format('Default ({})', translate(defOpt.label))
  }

  return {
    provider,
    providerLabel,
    providerReady,
    modelLabel,
    modelUnknown,
    thinkingLabel,
    thinkingExplicit,
    modeLabel,
    modeIdEffective: role.modeId ?? defModeId,
    modeExplicit,
  }
}
