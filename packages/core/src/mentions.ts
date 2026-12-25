import type { ServiceClient } from './client'
import type { NewAgentChoice } from './session'
import { t } from './i18n'
import {
  type Agent,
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
  return ch === undefined || !/[A-Za-z0-9._/-]/.test(ch)
}

interface AliasEntry {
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
    if (prev !== undefined && /[A-Za-z0-9._%+\-/]/.test(prev)) {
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
    const providerObj = byId.get(matched.providerId)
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
    const mention: DirectModelTarget = modelId
      ? { provider: matched.providerId, model: modelId }
      : { provider: matched.providerId }
    out.push({ mention, raw: text.slice(at, end) })
    plainStart = end
    pos = end
  }

  if (plainStart < text.length) out.push({ text: text.slice(plainStart) })
  return out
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
    const providerObj = byId.get(matched.providerId)
    if (providerObj) {
      const explicit = matchExplicitModelAt(raw, pos, providerObj)
      if (explicit) {
        modelId = explicit.modelId
        pos += explicit.consumed
      }
    }

    const dupKey = `${matched.providerId}:${modelId ?? ''}`
    if (!targets.some((t) => `${t.provider}:${t.model ?? ''}` === dupKey)) {
      targets.push(modelId ? { provider: matched.providerId, model: modelId } : { provider: matched.providerId })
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

const WRITE_INTENT_RE =
  /(实现|修改|改动|改一下|改下|改掉|重写|重构|新增|添加|创建|编写|写一个|写一份|写个|生成|修复|修一下|修下|补上|补充|删除|移除|落地|产出|\b(?:implement|refactor|rewrite|edit|modify|fix|write|create|add|generate|update|remove|delete|patch|build)\b)/i

const READ_ONLY_RE =
  /只读|仅(?:限)?(?:检查|审阅|审查|分析)|(?:不要|不用|无需|禁止|请勿|别|不得|不允许|不需要|不)\s*(?:对.{0,16}?|做任何|进行|直接|再)?(?:写|改|修|动|删|新增|添加|生成|编辑|实现|操作)|\b(?:read[- ]only|review[- ]only|(?:do not|don't|never|without|no)\s+(?:\w+\s+){0,2}(?:edit|modif|chang|updat|fix|writ|touch|delet|patch|creat|remov)\w*)\b/i

export function inferMentionIsolation(prompt: string): 'readonly' | 'isolated' {
  const clean = prompt
    .replace(/`[^`]*`/g, ' ')
    .replace(/@\S+|《[^》]*》|\[[^\]\n]*\]/g, ' ')
    .replace(/(?:这次|本次|上次|这些|当前|之前|刚才|已有|提交的|这份|这个)(?:的)?(?:修改|改动|修复|实现|重构)/g, '')
    .replace(/\b(?:the|this|that|my|your|our|latest)\s+(?:fix|patch|update|edit|build)\b/gi, '')
  if (READ_ONLY_RE.test(clean)) return 'readonly'
  const read =
    /审查|审阅|检查|核查|挑刺|看看|看下|看一下|分析|对比|比较|解释|说明|评估|建议|思路|为什么|怎么|是否|有没有|\b(?:review|audit|check|verify|inspect|explain|analyze|analyse|compare|why|how|what)\b/i.exec(
      clean,
    )
  const write = WRITE_INTENT_RE.exec(clean)
  if (!write) return 'readonly'
  if (
    read &&
    read.index < write.index &&
    !/(?:并且|并|然后|顺便|再|同时|以及|和|[，,。；;]|\b(?:and|then|also)\b)\s*$/i.test(clean.slice(0, write.index))
  )
    return 'readonly'
  return 'isolated'
}

export interface MentionInput {
  task?: string
  images?: Record<string, unknown>[]
  attachments?: Record<string, unknown>[]
}

export function mentionChoice(
  current: NewAgentChoice,
  target: DirectModelTarget,
  providers: readonly Provider[],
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
    thinkingId: model?.defaultThinking,
    modeId: sameProvider ? current.modeId : (provider?.defaultMode ?? provider?.modes[0]?.id),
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
  const isolation = inferMentionIsolation(task) === 'readonly' ? 'shared-readonly' : 'isolated'
  const wakeGroupId = targets.length > 1 ? 'grp-' + Date.now().toString(36) : undefined
  const results = await Promise.allSettled(
    targets.map(async (target) => {
      const provider = providers.find((entry) => entry.id === target.provider)
      if (!provider || !providerAvailable(provider)) throw new Error(t('The mentioned provider is not available'))
      const result = await client.request(
        'agent.worker.mention.request',
        {
          parentAgentId,
          to: target.provider,
          model: target.model || providerDefaultModel(provider)?.id,
          isolation,
          notifyParent: true,
          context: { mode: 'brief' },
          task,
          prompt,
          label: task.slice(0, 42),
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
