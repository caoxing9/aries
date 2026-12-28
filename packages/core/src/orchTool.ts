import type { Agent, Provider, WorkerDiffStat } from './model'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

export interface OrchestrationToolInfo {
  action: string
  label: string
  summary: string
  providerId?: string
  workerId?: string
}

export interface ExtractedToolWorker {
  workerId: string
  label?: string
  provider?: string
  model?: string
  role?: string
  status?: string
  phase?: string
  group?: string
  isolation?: string
  diffStat?: WorkerDiffStat
  error?: string
  sourceAction?: string
  hasOutcome?: boolean
}

const str = (d: Json | undefined, k: string): string | undefined =>
  d && typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined

const LITERAL_WORKER_ID_RE = /^[A-Za-z0-9_-]+$/
const EVIDENCE_ACTIONS = new Set(['delegate', 'spawn', 'wait', 'send', 'read', 'apply'])

function parseJsonObject(raw: string): Json | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : undefined
  } catch {
    return undefined
  }
}

function asJsonObject(value: unknown): Json | undefined {
  if (!value) return undefined
  if (typeof value === 'string') return parseJsonObject(value)
  if (typeof value === 'object' && !Array.isArray(value)) return value as Json
  return undefined
}

function unwrapMcpWrapper(obj: Json): Json {
  const isWrapper = ('ServerName' in obj || 'server_name' in obj) && ('ToolName' in obj || 'tool_name' in obj)
  if (!isWrapper) return obj
  return asJsonObject(obj.Arguments) ?? asJsonObject(obj.arguments) ?? obj
}

export function extractOrchestrationInputObject(detail: Json): Json | undefined {
  const raw =
    asJsonObject(detail.input) ?? asJsonObject(detail.arguments) ?? (str(detail, 'action') ? detail : undefined)
  return raw ? unwrapMcpWrapper(raw) : undefined
}

function extractJsonBeforeInbox(raw: string): Json | undefined {
  const direct = parseJsonObject(raw)
  if (direct) return direct
  const inboxAt = raw.indexOf('\n\n[Aries Inbox')
  if (inboxAt > 0) {
    const beforeInbox = parseJsonObject(raw.slice(0, inboxAt))
    if (beforeInbox) return beforeInbox
  }
  const end = raw.lastIndexOf('\n}\n')
  if (end > 0) return parseJsonObject(raw.slice(0, end + 2))
  return undefined
}

export function extractOrchestrationOutputObject(output: unknown): Json | undefined {
  if (!output) return undefined
  if (typeof output === 'string') return extractJsonBeforeInbox(output)
  if (Array.isArray(output)) {
    for (const part of output) {
      if (part && typeof part === 'object' && typeof (part as Json).text === 'string') {
        const parsed = extractOrchestrationOutputObject((part as Json).text)
        if (parsed) return parsed
      }
    }
    return undefined
  }
  if (typeof output === 'object') {
    const obj = output as Json
    if (Array.isArray(obj.content)) return extractOrchestrationOutputObject(obj.content)
    const hasOrchKeys =
      'workerId' in obj ||
      'agent' in obj ||
      'completed' in obj ||
      'waitingOnHuman' in obj ||
      'stillRunning' in obj ||
      'workers' in obj ||
      'providers' in obj ||
      'boardId' in obj ||
      'summary' in obj ||
      'applied' in obj ||
      'cleaned' in obj ||
      'canceled' in obj ||
      'peer' in obj
    if (!hasOrchKeys && typeof obj.text === 'string') {
      return extractOrchestrationOutputObject(obj.text)
    }
    return obj
  }
  return undefined
}

export function isOrchestrationToolErrorOutput(output: unknown): boolean {
  if (!output) return false
  if (typeof output === 'object' && !Array.isArray(output) && (output as Json).isError === true) {
    return true
  }
  return extractOrchestrationOutputObject(output)?.isError === true
}

export function isPeerOrchestrationOutput(detail: Json): boolean {
  if (detail.peer === true) return true
  return extractOrchestrationOutputObject(detail.output)?.peer === true
}

export function inferOrchestrationActionFromOutput(outputObj: Json | undefined): string | undefined {
  if (!outputObj) return undefined
  if (outputObj.applied === true) return 'apply'
  if (outputObj.cleaned === true) return 'cleanup'
  if (outputObj.canceled === true) return 'cancel'
  if (Array.isArray(outputObj.providers)) return 'targets'
  if (
    typeof outputObj.timedOut === 'boolean' &&
    (Array.isArray(outputObj.completed) ||
      Array.isArray(outputObj.stillRunning) ||
      Array.isArray(outputObj.waitingOnHuman))
  ) {
    return 'wait'
  }
  if (Array.isArray(outputObj.workers)) return 'status'
  if (Array.isArray(outputObj.candidates) && typeof outputObj.provider === 'string') return 'route'
  if (typeof outputObj.workerId === 'string') {
    if (Array.isArray(outputObj.messages)) return 'read'
    if (
      typeof outputObj.patch === 'string' ||
      (typeof outputObj.baseSha === 'string' && Array.isArray(outputObj.files))
    ) {
      return 'diff'
    }
    if (typeof outputObj.runDir === 'string' && Array.isArray(outputObj.artifacts)) return 'artifacts'
    if (typeof outputObj.isolation === 'string' || !!asJsonObject(outputObj.agent)) return 'delegate'
    if (typeof outputObj.delivery === 'string') return 'send'
  }
  if (typeof outputObj.boardId === 'string') {
    if (Array.isArray(outputObj.items)) return 'board_list'
    if (Array.isArray(outputObj.deletedIds) || typeof outputObj.deletedCount === 'number') return 'board_delete'
    if (!!asJsonObject(outputObj.item) && typeof outputObj.content === 'string') return 'board_read'
    if (asJsonObject(outputObj.item)) return 'board_publish'
  }
  return undefined
}

function partialActionFromRawString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const m = /"action"\s*:\s*"([^"]+)"/.exec(raw)
  return m && m[1].trim() ? m[1].trim().toLowerCase() : undefined
}

export function orchestrationToolAction(detail: Json): string | undefined {
  const inputObj = extractOrchestrationInputObject(detail)
  const fromInput = str(inputObj, 'action')?.trim().toLowerCase()
  if (fromInput) return fromInput
  for (const key of ['input', 'arguments'] as const) {
    const partial = partialActionFromRawString(detail[key])
    if (partial) return partial
  }
  return inferOrchestrationActionFromOutput(extractOrchestrationOutputObject(detail.output))
}

const LEGACY_MCP_SHELL_NAME_RE = /^mcp tool\s+(?:[\w.:/-]+(?:__|[./:]))?aries[_-]orch$/i

function isShellDetail(tool: Tool): boolean {
  return tool.detailType === 'shell' || tool.detail.type === 'shell'
}

function isLegacyMcpShell(tool: Tool): boolean {
  return isShellDetail(tool) && LEGACY_MCP_SHELL_NAME_RE.test(tool.name.trim())
}

export function orchestrationToolActions(tool: Tool): string[] {
  if (Array.isArray(tool.detail.orchActions)) {
    const list: string[] = []
    for (const raw of tool.detail.orchActions) {
      if (typeof raw === 'string' && raw.trim()) {
        const act = raw.trim().toLowerCase()
        if (!list.includes(act)) list.push(act)
      }
    }
    return list
  }
  if (isShellDetail(tool) && !isLegacyMcpShell(tool)) return []
  const act = orchestrationToolAction(tool.detail)
  return act ? [act] : []
}

function clipSnippet(raw: string | undefined, max = 72): string {
  if (!raw) return ''
  const line =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

function diffStatOf(v: unknown): WorkerDiffStat | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const ds = v as Json
  const additions = typeof ds.additions === 'number' ? ds.additions : 0
  const deletions = typeof ds.deletions === 'number' ? ds.deletions : 0
  const files = Array.isArray(ds.files) ? ds.files.filter((f): f is string => typeof f === 'string') : []
  if (additions === 0 && deletions === 0 && files.length === 0) return undefined
  return { additions, deletions, files }
}

function normalizeExtractedStatus(phase?: string, status?: string): { status?: string; hasOutcome: boolean } {
  const p = phase?.trim().toLowerCase()
  const s = status?.trim().toLowerCase()
  if (p === 'failed' || p === 'error') return { status: 'failed', hasOutcome: true }
  if (p === 'interrupted') return { status: 'interrupted', hasOutcome: true }
  if (p === 'canceled') return { status: 'canceled', hasOutcome: true }
  if (p === 'completed') return { status: 'completed', hasOutcome: true }
  if (p === 'waiting_human' || p === 'waiting') return { status: 'waiting', hasOutcome: false }
  if (p === 'running' || p === 'queued' || p === 'starting' || p === 'recovering' || p === 'settling') {
    return { status: 'running', hasOutcome: false }
  }
  if (s === 'error' || s === 'failed') return { status: 'failed', hasOutcome: true }
  if (s === 'interrupted') return { status: 'interrupted', hasOutcome: true }
  if (s === 'canceled' || s === 'removed') return { status: 'canceled', hasOutcome: true }
  if (s === 'completed') return { status: 'completed', hasOutcome: true }
  if (s === 'running' || s === 'initializing') return { status: 'running', hasOutcome: false }
  return { status: undefined, hasOutcome: false }
}

function workerFromJsonEntry(
  entry: unknown,
  fallbackAction?: string,
  defaultTerminal = false,
): ExtractedToolWorker | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const e = entry as Json
  const agentObj = asJsonObject(e.agent)
  const lineageObj = asJsonObject(agentObj?.lineage) ?? asJsonObject(e.lineage)
  const workerId = str(e, 'workerId') ?? str(agentObj, 'id') ?? ''
  if (!workerId) return null
  const phase =
    str(e, 'phase') ?? str(asJsonObject(e.execution), 'phase') ?? str(asJsonObject(agentObj?.execution), 'phase')
  const rawStatus = str(e, 'status') ?? str(agentObj, 'status')
  const norm = normalizeExtractedStatus(phase, rawStatus)
  const status = norm.status ?? (defaultTerminal ? 'completed' : undefined)
  const hasOutcome =
    typeof e.hasOutcome === 'boolean' ? e.hasOutcome : norm.hasOutcome || (defaultTerminal && status === 'completed')
  const failureObj = asJsonObject(e.lastFailure)
  const error = str(e, 'error') ?? str(failureObj, 'detail') ?? str(failureObj, 'reason')
  return {
    workerId,
    label: str(e, 'label') ?? str(lineageObj, 'label') ?? str(e, 'title') ?? str(agentObj, 'title'),
    provider: str(e, 'provider') ?? str(agentObj, 'provider'),
    model: str(e, 'model') ?? str(agentObj, 'model'),
    role: str(e, 'role') ?? str(lineageObj, 'role'),
    status,
    phase,
    group: str(e, 'group') ?? str(e, 'wakeGroupId') ?? str(lineageObj, 'wakeGroupId'),
    isolation: str(e, 'isolation') ?? str(lineageObj, 'isolation'),
    diffStat: diffStatOf(e.diffStat) ?? diffStatOf(lineageObj?.diffStat),
    error,
    sourceAction: str(e, 'sourceAction') ?? fallbackAction,
    hasOutcome,
  }
}

export function extractOrchestrationToolWorkers(tool: Tool): ExtractedToolWorker[] {
  if (tool.status === 'failed' || tool.detail.outputIsError === true || tool.detail.peer === true) {
    return []
  }

  const actions = orchestrationToolActions(tool)
  const primaryAction = actions.find((a) => EVIDENCE_ACTIONS.has(a)) ?? actions[0] ?? ''
  if (actions.length > 0 && !actions.some((a) => EVIDENCE_ACTIONS.has(a))) return []

  if (Array.isArray(tool.detail.orchWorkers)) {
    const out: ExtractedToolWorker[] = []
    for (const raw of tool.detail.orchWorkers) {
      const parsed = workerFromJsonEntry(raw, primaryAction || undefined)
      if (parsed) out.push(parsed)
    }
    return out
  }
  if (Array.isArray(tool.detail.orchActions)) return []
  if (isShellDetail(tool) && !isLegacyMcpShell(tool)) return []

  const isShell = isShellDetail(tool)
  if (!isShell && isOrchestrationToolErrorOutput(tool.detail.output)) return []
  const outputObj = extractOrchestrationOutputObject(tool.detail.output)
  if (outputObj?.isError === true || outputObj?.peer === true) return []

  const results: ExtractedToolWorker[] = []
  const seen = new Set<string>()
  const push = (w: ExtractedToolWorker | null) => {
    if (!w || seen.has(w.workerId)) return
    seen.add(w.workerId)
    results.push(w)
  }

  if (outputObj) {
    if (Array.isArray(outputObj.completed)) {
      for (const entry of outputObj.completed) push(workerFromJsonEntry(entry, 'wait', true))
    }
    if (Array.isArray(outputObj.waitingOnHuman)) {
      for (const entry of outputObj.waitingOnHuman) {
        const parsed = workerFromJsonEntry(entry, 'wait', false)
        if (parsed) push({ ...parsed, status: 'waiting', phase: 'waiting_human', hasOutcome: false })
      }
    }
    if (Array.isArray(outputObj.stillRunning)) {
      for (const entry of outputObj.stillRunning) {
        const parsed = workerFromJsonEntry(entry, 'wait', false)
        if (parsed) push({ ...parsed, status: parsed.status ?? 'running', hasOutcome: false })
      }
    }
    if (
      !Array.isArray(outputObj.completed) &&
      !Array.isArray(outputObj.waitingOnHuman) &&
      !Array.isArray(outputObj.stillRunning) &&
      !Array.isArray(outputObj.workers) &&
      !Array.isArray(outputObj.providers) &&
      typeof outputObj.boardId !== 'string' &&
      outputObj.cleaned !== true &&
      outputObj.canceled !== true &&
      !(typeof outputObj.baseSha === 'string' && Array.isArray(outputObj.files)) &&
      !(typeof outputObj.runDir === 'string' && Array.isArray(outputObj.artifacts))
    ) {
      const inferred = inferOrchestrationActionFromOutput(outputObj) ?? (primaryAction || undefined)
      push(workerFromJsonEntry(outputObj, inferred, false))
    }
  }

  const inputObj = extractOrchestrationInputObject(tool.detail)
  const inputTo = str(inputObj, 'to')
  const inputProvider = inputTo ? inputTo.split(':')[0]?.trim() : undefined
  const inputLabel = str(inputObj, 'label')
  const inputRole = str(inputObj, 'role')
  const inputGroup = str(inputObj, 'group') ?? str(inputObj, 'wakeGroupId')

  if (results.length === 1 && (primaryAction === 'delegate' || primaryAction === 'spawn')) {
    const only = results[0]
    results[0] = {
      ...only,
      label: only.label ?? inputLabel,
      provider: only.provider ?? inputProvider,
      role: only.role ?? inputRole,
      group: only.group ?? inputGroup,
    }
  }

  if (results.length === 0 && inputObj && tool.status !== 'canceled' && tool.status !== 'interrupted') {
    const ids: string[] = []
    const pushId = (raw: unknown) => {
      if (typeof raw === 'string') {
        const id = raw.trim()
        if (id && LITERAL_WORKER_ID_RE.test(id) && !ids.includes(id)) ids.push(id)
      }
    }
    pushId(inputObj.workerId)
    if (Array.isArray(inputObj.workerIds)) {
      for (const id of inputObj.workerIds) pushId(id)
    }
    for (const workerId of ids) {
      push({
        workerId,
        label: inputLabel,
        provider: inputProvider,
        role: inputRole,
        group: inputGroup,
        sourceAction: primaryAction || undefined,
        hasOutcome: false,
      })
    }
  }

  return results
}

export function orchestrationToolWorkerId(tool: Tool): string | undefined {
  const extracted = extractOrchestrationToolWorkers(tool)
  if (extracted.length > 1) return undefined
  if (extracted.length === 1 && extracted[0]?.workerId) return extracted[0].workerId
  const orchMeta = asJsonObject(tool.detail.orchMeta)
  const metaWorkerId = str(orchMeta, 'workerId')
  if (metaWorkerId) return metaWorkerId
  const inputObj = extractOrchestrationInputObject(tool.detail)
  const fromInput = str(inputObj, 'workerId')
  if (fromInput) return fromInput
  if (isShellDetail(tool) && !isLegacyMcpShell(tool)) return undefined
  const outputObj = extractOrchestrationOutputObject(tool.detail.output)
  if (outputObj?.peer === true) return undefined
  return str(outputObj, 'workerId') ?? str(asJsonObject(outputObj?.agent), 'id')
}

export function describeOrchestrationTool(
  tool: Tool,
  providers: readonly Provider[],
  worker: Agent | undefined,
  translate: (en: string) => string,
  format: (en: string, ...args: (string | number)[]) => string,
): OrchestrationToolInfo {
  const inputObj = extractOrchestrationInputObject(tool.detail)
  const rawOutputObj = extractOrchestrationOutputObject(tool.detail.output)
  const outputObj = rawOutputObj?.peer === true ? undefined : rawOutputObj
  const orchMeta = asJsonObject(tool.detail.orchMeta)
  const actions = orchestrationToolActions(tool)
  const extracted = extractOrchestrationToolWorkers(tool)
  const firstWorker = extracted.length === 1 ? extracted[0] : undefined
  const action = (
    firstWorker?.sourceAction ||
    actions.find((a) => a === 'wait' || a === 'delegate' || a === 'spawn') ||
    actions.find((a) => EVIDENCE_ACTIONS.has(a)) ||
    actions[0] ||
    (isShellDetail(tool) && !isLegacyMcpShell(tool) ? '' : orchestrationToolAction(tool.detail)) ||
    ''
  ).toLowerCase()
  const workerId = orchestrationToolWorkerId(tool)
  const toRaw = str(inputObj, 'to')
  const toProvider = toRaw ? toRaw.split(':')[0]?.trim() : undefined
  const providerId =
    firstWorker?.provider ??
    str(orchMeta, 'provider') ??
    str(outputObj, 'provider') ??
    str(asJsonObject(outputObj?.agent), 'provider') ??
    worker?.provider ??
    toProvider
  const providerLabel = providerId ? (providers.find((p) => p.id === providerId)?.label ?? providerId) : undefined
  const outputAgent = asJsonObject(outputObj?.agent)
  const outputLineage = asJsonObject(outputAgent?.lineage)
  const taskLabel =
    str(inputObj, 'label') ??
    firstWorker?.label ??
    str(orchMeta, 'label') ??
    str(outputObj, 'label') ??
    str(outputLineage, 'label') ??
    worker?.lineage?.label ??
    worker?.title
  const promptSnippet = clipSnippet(str(inputObj, 'prompt') ?? str(inputObj, 'text'))
  const workersArr = Array.isArray(outputObj?.workers) ? outputObj.workers : undefined
  const waitBucketCount =
    (Array.isArray(outputObj?.completed) ? outputObj.completed.length : 0) +
    (Array.isArray(outputObj?.waitingOnHuman) ? outputObj.waitingOnHuman.length : 0) +
    (Array.isArray(outputObj?.stillRunning) ? outputObj.stillRunning.length : 0)
  const workersCount = workersArr?.length ?? (waitBucketCount || extracted.length)
  const hasRunningWorker =
    workersArr?.some((w) => {
      const s = str(asJsonObject(w), 'status')
      return s === 'running' || s === 'initializing'
    }) ?? false
  const workersCountText = workersCount ? format(workersCount === 1 ? '{} worker' : '{} workers', workersCount) : ''

  switch (action) {
    case 'delegate':
    case 'spawn':
      return {
        action,
        label: providerLabel ? format('Delegating to {}', providerLabel) : translate('Orchestration'),
        summary: taskLabel || promptSnippet || str(inputObj, 'role') || str(orchMeta, 'role') || '',
        providerId,
        workerId,
      }
    case 'wait':
      return {
        action,
        label: translate('Waiting for sub-agents'),
        summary: taskLabel || workersCountText,
        providerId,
        workerId,
      }
    case 'status':
    case 'list':
      return {
        action,
        label:
          tool.status === 'running' || hasRunningWorker
            ? translate('Waiting for sub-agents')
            : translate('Orchestration'),
        summary: taskLabel || workersCountText,
        providerId,
        workerId,
      }
    case 'send': {
      const targetName = worker?.lineage?.label || worker?.title || taskLabel || providerLabel
      return {
        action,
        label: targetName ? format('Sent to {}', targetName) : translate('Orchestration'),
        summary: promptSnippet,
        providerId,
        workerId,
      }
    }
    case 'apply':
      return {
        action,
        label: translate('Apply changes'),
        summary: taskLabel || str(inputObj, 'path') || '',
        providerId,
        workerId,
      }
    case 'diff':
      return {
        action,
        label: translate('Preview diff'),
        summary: taskLabel || '',
        providerId,
        workerId,
      }
    case 'read':
      return {
        action,
        label: translate('Inspect'),
        summary: taskLabel || '',
        providerId,
        workerId,
      }
    case 'artifacts':
      return {
        action,
        label: translate('Artifacts'),
        summary: str(inputObj, 'path') || taskLabel || '',
        providerId,
        workerId,
      }
    case 'cancel':
      return {
        action,
        label: translate('Stop sub-agent'),
        summary: taskLabel || '',
        providerId,
        workerId,
      }
    case 'cleanup':
      return {
        action,
        label: translate('Clean up settled'),
        summary: taskLabel || '',
        providerId,
        workerId,
      }
    case 'board':
    case 'board_list':
    case 'board_read':
    case 'board_publish':
    case 'board_update':
    case 'board_delete':
      return {
        action,
        label: translate('Shared notes'),
        summary:
          str(inputObj, 'title') ||
          str(orchMeta, 'title') ||
          str(inputObj, 'summary') ||
          taskLabel ||
          str(inputObj, 'op') ||
          str(orchMeta, 'op') ||
          '',
        providerId,
        workerId,
      }
    default:
      return {
        action,
        label: translate('Orchestration'),
        summary: providerLabel || taskLabel || '',
        providerId,
        workerId,
      }
  }
}
