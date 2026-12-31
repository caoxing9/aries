import type { ServiceClient } from './client'
import type { NewAgentChoice } from './session'
import { t } from './i18n'
import { messageBody, onlyPictureNames, sentSegments, splitConversationMentions } from './text'
import {
  type Agent,
  type AgentRole,
  agentOf,
  type Model,
  type Provider,
  providerAvailable,
  providerDefaultModel,
  providerHasFamilySiblings,
} from './model'

export const MODEL_MENTION_PREFIX = 'model:'

export interface MentionableProvider {
  provider: Provider
  models: Model[]
  matchedByModel: boolean
}

export interface DirectModelTarget {
  role?: AgentRole
  provider: string
  model?: string
}

export interface DirectModelDispatch {
  targets: DirectModelTarget[]
  prompt: string
}

export interface ModelDisplayParts {
  providerId: string
  primary: string
  secondary?: string
  full: string
}

export type MentionTextPart = { text: string } | { mention: DirectModelTarget; raw: string }

export interface RoleMentionRef {
  id: string
  name: string
}

export function cleanModelId(modelId: string): string {
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed
}

export function modelDisplayParts(
  providerId: string,
  modelId: string | undefined,
  providers: readonly Provider[],
): ModelDisplayParts {
  const p = providers.find((x) => x.id === providerId)
  const pLabel = p?.label || providerId
  if (!modelId) return { providerId, primary: pLabel, full: pLabel }
  const m = p?.models.find((x) => x.id === modelId)
  const mLabel = m?.label || cleanModelId(modelId)
  const pLower = pLabel.toLowerCase()
  const mLower = mLabel.toLowerCase()
  const hasSiblings = providerHasFamilySiblings(providerId, providers)
  const firstWord = pLower.split(/\s+/)[0] ?? ''
  if (mLower.startsWith(pLower) || (!hasSiblings && firstWord.length >= 3 && mLower.startsWith(firstWord))) {
    return { providerId, primary: mLabel, full: mLabel }
  }
  return { providerId, primary: pLabel, secondary: mLabel, full: `${pLabel} · ${mLabel}` }
}

export function formatModelDisplay(
  providerId: string,
  modelId: string | undefined,
  providers: readonly Provider[],
): string {
  return modelDisplayParts(providerId, modelId, providers).full
}

export function mentionTargetDisplayParts(
  mention: DirectModelTarget,
  providers: readonly Provider[],
): ModelDisplayParts {
  const effectiveModel =
    mention.model ??
    (mention.role ? providerDefaultModel(providers.find((p) => p.id === mention.provider))?.id : undefined)
  return modelDisplayParts(mention.provider, effectiveModel, providers)
}

export function modelShortLabel(provider: Pick<Provider, 'label'>, model: Pick<Model, 'id' | 'label'>): string {
  const mLabel = model.label || model.id
  const pLabel = provider.label.trim()
  if (!pLabel) return mLabel
  const mLower = mLabel.toLowerCase()
  const pLower = pLabel.toLowerCase()
  if (mLower.startsWith(`${pLower} `)) {
    const rest = mLabel.slice(pLabel.length).trim()
    if (rest) return rest
  }
  const firstWord = pLabel.split(/\s+/)[0] ?? ''
  if (firstWord.length >= 3 && mLower.startsWith(`${firstWord.toLowerCase()} `)) {
    const rest = mLabel.slice(firstWord.length).trim()
    if (rest) return rest
  }
  return mLabel
}

export function modelMentionPath(providerId: string, modelId?: string): string {
  return modelId ? `${MODEL_MENTION_PREFIX}${providerId}:${modelId}` : `${MODEL_MENTION_PREFIX}${providerId}`
}

export function parseModelMentionPath(path: string): DirectModelTarget | null {
  if (!path.startsWith(MODEL_MENTION_PREFIX)) return null
  const rest = path.slice(MODEL_MENTION_PREFIX.length)
  if (!rest) return null
  const colon = rest.indexOf(':')
  if (colon < 0) return { provider: rest }
  const provider = rest.slice(0, colon)
  const model = rest.slice(colon + 1)
  if (!provider) return null
  return model ? { provider, model } : { provider }
}

export function orderedModelsOf(provider: Provider): Model[] {
  const list = provider.models ?? []
  const configuredIdx = provider.defaultModel ? list.findIndex((m) => m.id === provider.defaultModel) : -1
  const defIdx = configuredIdx >= 0 ? configuredIdx : list.findIndex((m) => m.isDefault)
  if (defIdx <= 0) return [...list]
  return [list[defIdx], ...list.slice(0, defIdx), ...list.slice(defIdx + 1)]
}

export function mentionableRoles(providers: readonly Provider[], query: string) {
  const needle = query.trim().toLowerCase()
  return providers
    .filter(providerAvailable)
    .flatMap((provider) =>
      (provider.roles ?? [])
        .filter(
          (role) =>
            !needle || role.name.toLowerCase().includes(needle) || role.description?.toLowerCase().includes(needle),
        )
        .map((role) => ({ role, provider })),
    )
}

export function filterMentionableProviders(
  providers: readonly Provider[],
  currentProviderId: string | undefined,
  query: string,
): MentionableProvider[] {
  const ready = providers.filter(providerAvailable)
  if (ready.length < 2) return []

  const q = query.trim().toLowerCase()
  const ordered = [
    ...ready.filter((p) => p.id !== currentProviderId && p.signedIn),
    ...ready.filter((p) => p.id !== currentProviderId && !p.signedIn),
    ...ready.filter((p) => p.id === currentProviderId),
  ]

  const out: MentionableProvider[] = []
  for (const p of ordered) {
    const models = orderedModelsOf(p)
    if (!q) {
      out.push({ provider: p, models, matchedByModel: false })
      continue
    }
    const providerMatches =
      q === '模型' ||
      p.id.toLowerCase().includes(q) ||
      p.label.toLowerCase().includes(q) ||
      (p.family ?? '').toLowerCase().includes(q)
    const matchingModels = models.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
    if (providerMatches) {
      const prioritized =
        matchingModels.length > 0 && matchingModels.length < models.length
          ? [...matchingModels, ...models.filter((m) => !matchingModels.includes(m))]
          : models
      out.push({ provider: p, models: prioritized, matchedByModel: false })
    } else if (matchingModels.length > 0) {
      out.push({ provider: p, models: matchingModels, matchedByModel: true })
    }
  }

  return out
}

export function mentionableConversations(
  agents: Readonly<Record<string, Agent>>,
  currentAgentId: string | undefined,
  query: string,
): Agent[] {
  const q = query.trim().toLowerCase()
  return Object.values(agents)
    .filter((a) => a.id !== currentAgentId && !a.archived && !a.parentId)
    .filter((a) => !q || a.title.toLowerCase().includes(q))
    .sort((x, y) => (y.updatedAt > x.updatedAt ? 1 : y.updatedAt < x.updatedAt ? -1 : 0))
    .slice(0, q ? 4 : 3)
}

function isBoundary(ch: string | undefined): boolean {
  return ch === undefined || !/[A-Za-z0-9._/\\-]/.test(ch)
}

interface AliasEntry {
  role?: AgentRole
  token: string
  providerId: string
  priority: number
  lower: string
}

interface ProviderAliasIndex {
  byId: Map<string, Provider>
  aliases: AliasEntry[]
  byFirstChar: Map<number, AliasEntry[]>
}

const allAliasCache = new WeakMap<readonly Provider[], ProviderAliasIndex>()
const readyAliasCache = new WeakMap<readonly Provider[], ProviderAliasIndex>()
const modelCandidatesCache = new WeakMap<Provider, { token: string; lower: string; modelId: string }[]>()

function lowerAsciiCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code
}

function getProviderAliases(providers: readonly Provider[], onlyReady = true): ProviderAliasIndex {
  const cache = onlyReady ? readyAliasCache : allAliasCache
  const hit = cache.get(providers)
  if (hit) return hit
  const source = onlyReady ? providers.filter(providerAvailable) : providers
  const byId = new Map<string, Provider>()
  const list: AliasEntry[] = []
  for (const p of source) {
    byId.set(p.id, p)
    for (const role of p.roles ?? []) {
      list.push({ token: role.name, lower: role.name.toLowerCase(), providerId: p.id, priority: 3, role })
    }
    const pref = `${MODEL_MENTION_PREFIX}${p.id}`
    list.push({ token: pref, lower: pref.toLowerCase(), providerId: p.id, priority: 0 })
    const idLower = p.id.toLowerCase()
    list.push({ token: p.id, lower: idLower, providerId: p.id, priority: 1 })
    if (p.label) {
      const lblLower = p.label.toLowerCase()
      if (lblLower !== idLower) {
        list.push({ token: p.label, lower: lblLower, providerId: p.id, priority: 2 })
      }
    }
  }
  list.sort((a, b) => b.token.length - a.token.length || a.priority - b.priority)
  const byFirstChar = new Map<number, AliasEntry[]>()
  for (const entry of list) {
    if (!entry.lower) continue
    const ch = entry.lower.charCodeAt(0)
    let bucket = byFirstChar.get(ch)
    if (!bucket) {
      bucket = []
      byFirstChar.set(ch, bucket)
    }
    bucket.push(entry)
  }
  const res = { byId, aliases: list, byFirstChar }
  cache.set(providers, res)
  return res
}

function getModelCandidates(provider: Provider): { token: string; lower: string; modelId: string }[] {
  const hit = modelCandidatesCache.get(provider)
  if (hit) return hit
  const candidates: { token: string; lower: string; modelId: string }[] = []
  for (const m of provider.models ?? []) {
    const idLower = m.id.toLowerCase()
    candidates.push({ token: m.id, lower: idLower, modelId: m.id })
    if (m.label) {
      const lblLower = m.label.toLowerCase()
      if (lblLower !== idLower) {
        candidates.push({ token: m.label, lower: lblLower, modelId: m.id })
      }
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length)
  modelCandidatesCache.set(provider, candidates)
  return candidates
}

const isModelEdgeCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45

const isModelBodyCode = (c: number): boolean => isModelEdgeCode(c) || c === 46 || c === 47

function matchExplicitModelAt(
  text: string,
  start: number,
  provider: Provider,
): { modelId: string; consumed: number } | null {
  if (text.charCodeAt(start) !== 58) return null
  const after = start + 1
  if (after >= text.length || /\s/.test(text[after])) return null

  const candidates = getModelCandidates(provider)
  for (const c of candidates) {
    const end = after + c.token.length
    if (end <= text.length && isBoundary(text[end]) && text.slice(after, end).toLowerCase() === c.lower) {
      return { modelId: c.modelId, consumed: 1 + c.token.length }
    }
  }
  let end = after
  while (end < text.length && isModelBodyCode(text.charCodeAt(end))) end++
  if (end > after && isModelEdgeCode(text.charCodeAt(after)) && isModelEdgeCode(text.charCodeAt(end - 1))) {
    const modelId = text.slice(after, end)
    return { modelId, consumed: 1 + modelId.length }
  }
  return null
}

function mentionTarget(entry: AliasEntry, model?: string): DirectModelTarget {
  if (entry.role) return { provider: entry.providerId, role: entry.role, model: entry.role.model }
  return model ? { provider: entry.providerId, model } : { provider: entry.providerId }
}

export function mentionToken(target: DirectModelTarget): string {
  return target.role ? `@${target.role.name}` : `@${modelMentionPath(target.provider, target.model)}`
}

export function plainMentionToken(target: DirectModelTarget): string {
  if (target.role) return `@${target.role.name}`
  return target.model ? `@${target.provider}:${target.model}` : `@${target.provider}`
}

export function splitModelMentions(text: string, providers: readonly Provider[]): MentionTextPart[] {
  if (!text || !providers.length || !text.includes('@')) return text ? [{ text }] : []
  const { byId, byFirstChar } = getProviderAliases(providers, false)
  const out: MentionTextPart[] = []
  let plainStart = 0
  let pos = 0

  while (pos < text.length) {
    const at = text.indexOf('@', pos)
    if (at < 0 || at + 1 >= text.length) break
    const prev = at > 0 ? text[at - 1] : undefined
    if (prev !== undefined && /[A-Za-z0-9._%+\-/\\]/.test(prev)) {
      pos = at + 1
      continue
    }
    const start = at + 1
    const first = text.charCodeAt(start)
    const bucket = byFirstChar.get(first < 128 ? lowerAsciiCode(first) : text[start].toLowerCase().charCodeAt(0))
    if (!bucket) {
      pos = at + 1
      continue
    }
    let matched: AliasEntry | null = null
    for (const entry of bucket) {
      const tokLen = entry.token.length
      if (start + tokLen > text.length || !isBoundary(text[start + tokLen])) continue
      if (text.slice(start, start + tokLen).toLowerCase() === entry.lower) {
        matched = entry
        break
      }
    }
    if (!matched) {
      pos = at + 1
      continue
    }
    let end = start + matched.token.length
    let modelId: string | undefined
    const providerObj = !matched.role && byId.get(matched.providerId)
    if (providerObj && text.charCodeAt(end) === 58) {
      const explicit = matchExplicitModelAt(text, end, providerObj)
      if (explicit) {
        modelId = explicit.modelId
        end += explicit.consumed
      }
    }
    if (!isBoundary(text[end])) {
      pos = at + 1
      continue
    }
    if (at > plainStart) out.push({ text: text.slice(plainStart, at) })
    const mention = mentionTarget(matched, modelId)
    out.push({ mention, raw: text.slice(at, end) })
    plainStart = end
    pos = end
  }

  if (plainStart < text.length) out.push({ text: text.slice(plainStart) })
  return out
}

export function roleMentionsOf(
  text: string,
  providers: readonly Provider[],
  imageNames?: readonly string[],
): RoleMentionRef[] {
  const { words, referred } = messageBody(text)
  if (!words || !providers.length || !words.includes('@')) return []
  if (imageNames?.length && onlyPictureNames(words, imageNames)) return []
  const seen = new Set<string>()
  const roles: RoleMentionRef[] = []
  for (const seg of sentSegments(words)) {
    if (!('text' in seg)) continue
    for (const piece of splitConversationMentions(seg.text, referred)) {
      if (!('text' in piece)) continue
      for (const part of splitModelMentions(piece.text, providers)) {
        if (!('mention' in part) || !part.mention.role) continue
        const { id, name } = part.mention.role
        if (seen.has(id)) continue
        seen.add(id)
        roles.push({ id, name })
      }
    }
  }
  return roles
}

export function parseLeadingModelMentions(raw: string, providers: readonly Provider[]): DirectModelDispatch | null {
  const { byId, aliases } = getProviderAliases(providers, false)

  let pos = 0
  const len = raw.length
  const targets: DirectModelTarget[] = []

  const skipSpaces = () => {
    while (pos < len && /\s/.test(raw[pos])) pos++
  }

  skipSpaces()
  while (pos < len && raw[pos] === '@') {
    const start = pos + 1
    let matched: AliasEntry | null = null
    for (const entry of aliases) {
      const tokEnd = start + entry.token.length
      if (tokEnd <= len && isBoundary(raw[tokEnd]) && raw.slice(start, tokEnd).toLowerCase() === entry.lower) {
        matched = entry
        break
      }
    }
    if (!matched) break
    pos = start + matched.token.length

    let modelId: string | undefined
    const providerObj = !matched.role && byId.get(matched.providerId)
    if (providerObj) {
      const explicit = matchExplicitModelAt(raw, pos, providerObj)
      if (explicit) {
        modelId = explicit.modelId
        pos += explicit.consumed
      }
    }

    const target = mentionTarget(matched, modelId)
    if (
      !targets.some((t) => t.provider === target.provider && t.model === target.model && t.role?.id === target.role?.id)
    ) {
      targets.push(target)
    }

    const save = pos
    while (pos < len && /[\s,，、+]/.test(raw[pos])) pos++
    if (pos < len && raw[pos] === '@') {
      continue
    }
    pos = save
    if (pos < len && /[:：,，]/.test(raw[pos])) pos++
    skipSpaces()
    break
  }

  if (targets.length === 0) return null
  return {
    targets,
    prompt: raw.slice(pos).trim(),
  }
}

export interface MentionInput {
  task?: string
  images?: Record<string, unknown>[]
  attachments?: Record<string, unknown>[]
  resolveModeId?: (target: DirectModelTarget, provider: Provider) => string | undefined
}

export function mentionModeId(
  parent: Pick<Agent, 'provider' | 'modeId'>,
  target: DirectModelTarget,
  defaultModeId?: string,
): string | undefined {
  if (target.role) return undefined
  if (target.provider === parent.provider) return parent.modeId
  return defaultModeId
}

export function mentionChoice(
  current: NewAgentChoice,
  target: DirectModelTarget,
  providers: readonly Provider[],
  defaultModeId?: string,
): NewAgentChoice {
  const provider = providers.find((entry) => entry.id === target.provider)
  const model = target.model
    ? provider?.models.find((entry) => entry.id === target.model)
    : providerDefaultModel(provider)
  const sameProvider = current.provider === target.provider
  return {
    ...(sameProvider ? current : {}),
    provider: target.provider,
    model: target.model ?? model?.id,
    thinkingId: target.role?.thinkingOptionId ?? model?.defaultThinking,
    modeId: target.role
      ? (target.role.modeId ?? provider?.defaultMode ?? provider?.modes[0]?.id)
      : sameProvider
        ? current.modeId
        : (defaultModeId ?? provider?.defaultMode ?? provider?.modes[0]?.id),
  }
}

export function conversationMentions(
  message: string,
  draft: string,
  providers: readonly Provider[],
  attachments: readonly { kind: string; status?: string; file?: unknown }[],
  queued: boolean,
) {
  const mentions = parseLeadingModelMentions(message, providers)
  const draftMentions = !mentions && attachments.length ? parseLeadingModelMentions(draft, providers) : null
  const roleAfterAttachment = Boolean(draftMentions?.targets.some((target) => target.role))
  const effective = roleAfterAttachment ? draftMentions : mentions
  const viaParent = Boolean(effective?.targets.some((target) => target.role))
  return {
    direct: viaParent ? null : mentions,
    issue: mentionIssue(effective, draft, providers, attachments, { queued: queued && !viaParent }),
  }
}

export function mentionIssue(
  direct: DirectModelDispatch | null,
  raw: string,
  providers: readonly Provider[],
  attachments: readonly { kind: string; status?: string; file?: unknown }[],
  options: { queued?: boolean; singleTargetOnly?: boolean } = {},
): string | undefined {
  if ((!direct && /^\s*@model:/i.test(raw)) || direct?.prompt.startsWith('@model:'))
    return t('The mentioned provider is not available')
  if (!direct) {
    if (attachments.length && parseLeadingModelMentions(raw, providers)) return t('Put @model before the attachments')
    return
  }
  if (
    direct.targets.some(
      (target) => !providers.some((entry) => entry.id === target.provider && providerAvailable(entry)),
    )
  )
    return t('The mentioned provider is not available')
  if (direct.targets.some((target) => target.role) && !direct.prompt && !attachments.length)
    return t('Add a task after the role name')
  if (options.queued) return t('Send @model requests directly, not as a queued message')
  if (options.singleTargetOnly && direct.targets.length > 1)
    return t('Start the conversation before asking multiple models')
  if (attachments.some((entry) => entry.kind === 'file' && entry.status === 'uploading'))
    return t('Wait for the files to finish uploading')
  if (attachments.some((entry) => entry.kind === 'file' && (entry.status !== 'ready' || !entry.file)))
    return t('Remove failed uploads or try uploading again')
}

export async function sendDirectMentions(
  client: Pick<ServiceClient, 'request'>,
  providers: readonly Provider[],
  parentAgentId: string,
  targets: readonly DirectModelTarget[],
  prompt: string,
  input: MentionInput = {},
) {
  const task = input.task ?? prompt
  const wakeGroupId = targets.length > 1 ? 'grp-' + Date.now().toString(36) : undefined
  const results = await Promise.allSettled(
    targets.map(async (target) => {
      const provider = providers.find((entry) => entry.id === target.provider)
      if (!provider || !providerAvailable(provider)) throw new Error(t('The mentioned provider is not available'))
      const modeId = target.role ? undefined : input.resolveModeId?.(target, provider)
      const result = await client.request(
        'agent.worker.mention.request',
        {
          parentAgentId,
          to: target.provider,
          model: target.model || providerDefaultModel(provider)?.id,
          agentRoleId: target.role?.id,
          ...(modeId ? { modeId } : {}),
          isolation: 'isolated',
          notifyParent: true,
          context: { mode: 'brief' },
          task,
          prompt,
          label: target.role ? target.role.name + ' · ' + task.slice(0, 42) : task.slice(0, 42),
          images: input.images,
          attachments: input.attachments,
          wakeGroupId,
        },
        180_000,
      )
      const worker = agentOf(result.agent)
      if (!worker) throw new Error(t('The service did not return the requested model'))
      return worker
    }),
  )
  const created: Agent[] = []
  const failedTargets: DirectModelTarget[] = []
  let firstError: unknown
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') created.push(result.value)
    else {
      failedTargets.push(targets[index])
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason)
      firstError ??= message.includes('Unsupported service request: agent.worker.mention.request')
        ? new Error(t('Update Aries on the computer to send @model requests'))
        : new Error(t(message))
    }
  })
  return { created, failedTargets, firstError }
}
