import {
  type AgentRole,
  type AgentRoleContext,
  type AgentRoleShortcut,
  type AgentRoleWorkspace,
  type Model,
  type Opt,
  type Provider,
  providerAvailable,
  providerDefaultModel,
  providerFamily,
} from '@aries/core/model'
import { modeForRank, modeRank } from '@aries/core/orchestration'
import { choiceFor, defaultThinking, forbiddenModel, thinkingOptions } from '../composer/controls'

type Json = Record<string, unknown>

export type RoleNotifyDraft = '' | 'true' | 'false'

export interface RoleDraft {
  name: string
  icon: string
  provider: string
  model: string
  modeId: string
  thinkingOptionId: string
  description: string
  instructions: string
  workspace: '' | AgentRoleWorkspace
  context: '' | AgentRoleContext
  notifyParent: RoleNotifyDraft
  shortcut: '' | AgentRoleShortcut
}

export interface RoleSummary {
  provider?: Provider
  providerLabel: string
  providerReady: boolean
  modelLabel: string
  modelTitle?: string
  modelExplicit: boolean
  modelUnknown: boolean
  thinkingLabel?: string
  thinkingTitle?: string
  thinkingExplicit: boolean
  modeLabel?: string
  modeTitle?: string
  modeIdEffective?: string
  modeExplicit: boolean
  workspaceLabel?: string
  contextLabel?: string
  notifyParentLabel?: string
  shortcutLabel?: string
  behaviorTags: string[]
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
    workspace: '',
    context: '',
    notifyParent: '',
    shortcut: '',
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
    workspace: role.workspace ?? '',
    context: role.context ?? '',
    notifyParent: role.notifyParent === undefined ? '' : role.notifyParent ? 'true' : 'false',
    shortcut: role.shortcut ?? '',
  }
}

function sourceModeRank(
  provider: Provider | undefined,
  providerId: string,
  modeId: string,
  providers: readonly Provider[],
): number {
  const declared = provider?.capabilities?.modeRanks?.[modeId]
  if (declared !== undefined) return declared
  if (modeId === 'read-only') return 0
  return modeRank(providerFamily(provider?.id ?? providerId, providers), modeId, provider)
}

function nextRoleMode(
  draft: RoleDraft,
  prev: Provider | undefined,
  next: Provider,
  providers: readonly Provider[],
  fallbackMode: string,
): string | null {
  if (!next.modes.length) return ''
  if (!draft.modeId) return (prev?.modes.length ?? 0) > 0 ? '' : fallbackMode
  const sourceRank = sourceModeRank(prev, draft.provider, draft.modeId, providers)
  const nextFam = providerFamily(next.id, providers)
  const exact = next.modes.find((m) => m.id === draft.modeId)
  if (exact && modeRank(nextFam, exact.id, next) === sourceRank) return exact.id
  if (sourceRank === 0) {
    const ro = next.capabilities?.readOnlyMode
    if (ro && next.modes.some((m) => m.id === ro)) return ro
  }
  const candidate = modeForRank(next, sourceRank)
  if (candidate && modeRank(nextFam, candidate, next) <= sourceRank) return candidate
  return exact ? null : draft.modeId
}

export function switchRoleProvider(
  draft: RoleDraft,
  nextProviderId: string,
  providers: readonly Provider[],
): RoleDraft {
  const prev = providers.find((p) => p.id === draft.provider)
  const next = providers.find((p) => p.id === nextProviderId)
  if (!next) {
    return { ...draft, provider: nextProviderId, model: '', modeId: '', thinkingOptionId: '' }
  }
  const defaults = defaultsFromProvider(next)
  const modeId = nextRoleMode(draft, prev, next, providers, defaults.modeId)
  if (modeId === null) return draft
  const prevModels = selectableModelsForRole(prev)
  const nextModels = selectableModelsForRole(next)
  const model = !nextModels.length
    ? ''
    : !draft.model && prevModels.length > 0
      ? ''
      : draft.model && nextModels.some((m) => m.id === draft.model)
        ? draft.model
        : defaults.model

  const prevLevels = roleThinkingOptions(prev, draft.model)
  const nextLevels = roleThinkingOptions(next, model)
  const thinkingOptionId = !nextLevels.length
    ? ''
    : !draft.thinkingOptionId && prevLevels.length > 0
      ? ''
      : draft.thinkingOptionId && nextLevels.some((o) => o.id === draft.thinkingOptionId)
        ? draft.thinkingOptionId
        : (defaultRoleThinking(next, model) ?? nextLevels[0]?.id ?? '')

  return { ...draft, provider: next.id, model, modeId, thinkingOptionId }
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

export function roleWithShortcut(
  roles: readonly AgentRole[],
  shortcut: AgentRoleShortcut,
  excludeRoleId?: string,
): AgentRole | undefined {
  return roles.find((r) => r.shortcut === shortcut && r.id !== excludeRoleId)
}

export function roleFromDraft(draft: RoleDraft, existingId?: string): AgentRole {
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
  const model = draft.model.trim()
  if (model) role.model = model
  const modeId = draft.modeId.trim()
  if (modeId) role.modeId = modeId
  const thinkingOptionId = draft.thinkingOptionId.trim()
  if (thinkingOptionId) role.thinkingOptionId = thinkingOptionId
  if (draft.workspace) role.workspace = draft.workspace
  if (draft.context) role.context = draft.context
  if (draft.notifyParent === 'true') role.notifyParent = true
  else if (draft.notifyParent === 'false') role.notifyParent = false
  if (draft.shortcut) role.shortcut = draft.shortcut
  return role
}

export function upsertRole(roles: readonly AgentRole[], saved: AgentRole): AgentRole[] {
  const exists = roles.some((r) => r.id === saved.id)
  const cleared = saved.shortcut
    ? roles.map((r) => {
        if (r.id === saved.id || r.shortcut !== saved.shortcut) return r
        const { shortcut: _removed, ...rest } = r
        return rest
      })
    : [...roles]
  return exists ? cleared.map((r) => (r.id === saved.id ? saved : r)) : [...cleared, saved]
}

export function removeRole(roles: readonly AgentRole[], roleId: string): AgentRole[] {
  return roles.filter((r) => r.id !== roleId)
}

export function isRoleReadOnlyMode(provider: Provider | undefined, modeId: string | undefined): boolean {
  return !!provider && !!modeId && modeRank(providerFamily(provider.id, [provider]), modeId, provider) === 0
}

export function roleModeHint({
  modeError,
  providerIsAvailable,
  modesSupported,
  effectiveMode,
  provider,
  workspace,
}: {
  modeError: string | null
  providerIsAvailable: boolean
  modesSupported: boolean
  effectiveMode: Opt | undefined
  provider: Provider | undefined
  workspace: '' | AgentRoleWorkspace
}): string | undefined {
  if (modeError) return modeError
  if (!providerIsAvailable) return undefined
  if (!modesSupported) return 'This provider does not support configurable safety levels.'
  if (workspace === 'shared' && isRoleReadOnlyMode(provider, effectiveMode?.id)) {
    return 'Read-only in the shared directory. Cannot edit files.'
  }
  return effectiveMode?.description || undefined
}

export function roleWorkspaceLabel(workspace: AgentRoleWorkspace | undefined): string | undefined {
  if (workspace === 'shared') return 'Shared directory'
  if (workspace === 'isolated') return 'Isolated workspace'
  return undefined
}

export function roleWorkspaceHint(workspace: '' | AgentRoleWorkspace): string | undefined {
  if (workspace === 'shared') return 'Uses the current conversation directory.'
  if (workspace === 'isolated') return 'Runs in a separate copy without touching the current directory.'
  return undefined
}

export function roleContextLabel(context: AgentRoleContext | undefined): string | undefined {
  if (context === 'clean') return 'No context'
  if (context === 'brief') return 'Conversation brief'
  if (context === 'diff') return 'Current Git diff'
  if (context === 'fork') return 'Inherit session'
  return undefined
}

export function roleContextHint(context: '' | AgentRoleContext): string | undefined {
  if (context === 'clean') return 'Starts fresh without parent conversation history.'
  if (context === 'brief') return 'Passes a concise summary of the parent conversation.'
  if (context === 'diff') return 'Includes the current Git diff and changed files.'
  if (context === 'fork') return 'Continues the current chat, or falls back to a brief.'
  return undefined
}

export function roleNotifyParentLabel(notifyParent: boolean | undefined): string | undefined {
  if (notifyParent === true) return 'Auto-notify parent'
  if (notifyParent === false) return 'Don’t notify'
  return undefined
}

export function roleNotifyParentHint(notifyParent: RoleNotifyDraft): string | undefined {
  if (notifyParent === 'true') return 'Automatically sends results back to the parent conversation.'
  if (notifyParent === 'false') return 'Finishes quietly without waking the parent conversation.'
  return undefined
}

export function roleShortcutHint(shortcut: '' | AgentRoleShortcut): string | undefined {
  if (shortcut === 'review') {
    return 'Used by Review changes. Typing /review prefers the provider’s native command.'
  }
  if (shortcut === 'btw') return 'Used when you run /btw.'
  return undefined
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
  const modelExplicit = !!role.model
  const modelUnknown = !!role.model && !!provider && !matchedModel
  const modelLabel = role.model
    ? (matchedModel?.label ?? role.model)
    : (defModel?.label ?? translate('Provider default'))
  const modelTitle = !role.model && defModel ? format('Default ({})', defModel.label) : undefined

  const thinkingOpts = roleThinkingOptions(provider, role.model ?? '')
  let thinkingLabel: string | undefined
  let thinkingTitle: string | undefined
  let thinkingExplicit = false
  if (role.thinkingOptionId) {
    const matched = thinkingOpts.find((o) => o.id === role.thinkingOptionId)
    thinkingLabel = translate(matched?.label ?? role.thinkingOptionId)
    thinkingExplicit = true
  } else if (thinkingOpts.length > 0) {
    const defId = defaultRoleThinking(provider, role.model ?? '')
    const defOpt = thinkingOpts.find((o) => o.id === defId)
    if (defOpt) {
      thinkingLabel = translate(defOpt.label)
      thinkingTitle = format('Default ({})', thinkingLabel)
    }
  }

  let modeLabel: string | undefined
  let modeTitle: string | undefined
  let modeExplicit = false
  const defModeId = defaultRoleMode(provider)
  if (role.modeId) {
    const matched = provider?.modes.find((m) => m.id === role.modeId)
    modeLabel = matched ? translate(matched.label) : role.modeId
    modeExplicit = true
  } else if (defModeId) {
    const defOpt = provider?.modes.find((m) => m.id === defModeId)
    if (defOpt) {
      modeLabel = translate(defOpt.label)
      modeTitle = format('Default ({})', modeLabel)
    }
  }

  const workspaceKey = roleWorkspaceLabel(role.workspace)
  const workspaceLabel = workspaceKey ? translate(workspaceKey) : undefined
  const contextKey = roleContextLabel(role.context)
  const contextLabel = contextKey ? translate(contextKey) : undefined
  const notifyKey = roleNotifyParentLabel(role.notifyParent)
  const notifyParentLabel = notifyKey ? translate(notifyKey) : undefined
  const shortcutLabel = role.shortcut ? `/${role.shortcut}` : undefined
  const behaviorTags = [workspaceLabel, contextLabel, notifyParentLabel].filter((v): v is string => !!v)

  return {
    provider,
    providerLabel,
    providerReady,
    modelLabel,
    modelTitle,
    modelExplicit,
    modelUnknown,
    thinkingLabel,
    thinkingTitle,
    thinkingExplicit,
    modeLabel,
    modeTitle,
    modeIdEffective: role.modeId ?? defModeId,
    modeExplicit,
    workspaceLabel,
    contextLabel,
    notifyParentLabel,
    shortcutLabel,
    behaviorTags,
  }
}
