import type { Agent, Provider } from './model'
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

const str = (d: Json | undefined, k: string): string | undefined =>
  d && typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined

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
  const inner = asJsonObject(obj.Arguments) ?? asJsonObject(obj.arguments)
  return inner ?? obj
}

export function extractOrchestrationInputObject(detail: Json): Json | undefined {
  const raw =
    asJsonObject(detail.input) ?? asJsonObject(detail.arguments) ?? (str(detail, 'action') ? detail : undefined)
  return raw ? unwrapMcpWrapper(raw) : undefined
}

export function extractOrchestrationOutputObject(output: unknown): Json | undefined {
  if (!output) return undefined
  if (typeof output === 'string') {
    const direct = parseJsonObject(output)
    if (direct) return direct
    const end = output.lastIndexOf('\n}\n')
    if (end > 0) return parseJsonObject(output.slice(0, end + 2))
    return undefined
  }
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
    if (Array.isArray(obj.content)) {
      const parsed = extractOrchestrationOutputObject(obj.content)
      if (parsed) return parsed
    }
    if (typeof obj.text === 'string') {
      const parsed = extractOrchestrationOutputObject(obj.text)
      if (parsed) return parsed
    }
    return obj
  }
  return undefined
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
    if (
      typeof outputObj.patch === 'string' ||
      (typeof outputObj.baseSha === 'string' && Array.isArray(outputObj.files))
    ) {
      return 'diff'
    }
    if (typeof outputObj.runDir === 'string' && Array.isArray(outputObj.artifacts)) return 'artifacts'
    if (Array.isArray(outputObj.messages)) return 'read'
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

function parseShellFlag(cmd: string, flag: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s'"<>|;&]+))`)
  const m = re.exec(cmd)
  return m?.[1] ?? m?.[2] ?? m?.[3]
}

function parseShellCommand(cmd: string): {
  action: string
  op?: string
  to?: string
  label?: string
  role?: string
  title?: string
  workerId?: string
} {
  const match =
    /(?:^|[\s/'"`])aries(?:-service)?["'`]?\s+(delegate|worker|board)(?:\s+([a-z-]+))?(?:\s+([^\s'"<>|;&]+))?/.exec(cmd)
  if (!match) return { action: '' }
  const group = match[1]
  const sub = match[2] ?? ''
  const positional = match[3]
  const workerId = group === 'worker' && positional && !positional.startsWith('-') ? positional : undefined
  return {
    action: group === 'worker' ? sub || 'status' : group,
    op: group === 'board' ? sub || undefined : undefined,
    to: parseShellFlag(cmd, '--to'),
    label: parseShellFlag(cmd, '--label'),
    role: parseShellFlag(cmd, '--role'),
    title: parseShellFlag(cmd, '--title'),
    workerId,
  }
}

function isShellDetail(tool: Tool): boolean {
  return tool.detailType === 'shell' || tool.detail.type === 'shell'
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

export function orchestrationToolWorkerId(tool: Tool): string | undefined {
  const inputObj = extractOrchestrationInputObject(tool.detail)
  const outputObj = extractOrchestrationOutputObject(tool.detail.output)
  const direct = str(inputObj, 'workerId') ?? str(outputObj, 'workerId') ?? str(asJsonObject(outputObj?.agent), 'id')
  if (direct) return direct
  if (isShellDetail(tool)) {
    const cmd = str(tool.detail, 'command') ?? tool.summary
    if (cmd) return parseShellCommand(cmd).workerId
  }
  return undefined
}

export function describeOrchestrationTool(
  tool: Tool,
  providers: readonly Provider[],
  worker: Agent | undefined,
  translate: (en: string) => string,
  format: (en: string, ...args: (string | number)[]) => string,
): OrchestrationToolInfo {
  const inputObj = extractOrchestrationInputObject(tool.detail)
  const outputObj = extractOrchestrationOutputObject(tool.detail.output)
  const shellInfo = isShellDetail(tool)
    ? parseShellCommand(str(tool.detail, 'command') ?? tool.summary)
    : { action: '' }
  const action = (orchestrationToolAction(tool.detail) || shellInfo.action || '').toLowerCase()
  const workerId =
    str(inputObj, 'workerId') ??
    str(outputObj, 'workerId') ??
    str(asJsonObject(outputObj?.agent), 'id') ??
    shellInfo.workerId
  const toRaw = str(inputObj, 'to') ?? shellInfo.to
  const toProvider = toRaw ? toRaw.split(':')[0]?.trim() : undefined
  const providerId =
    str(outputObj, 'provider') ?? str(asJsonObject(outputObj?.agent), 'provider') ?? worker?.provider ?? toProvider
  const providerLabel = providerId ? (providers.find((p) => p.id === providerId)?.label ?? providerId) : undefined
  const outputAgent = asJsonObject(outputObj?.agent)
  const outputLineage = asJsonObject(outputAgent?.lineage)
  const taskLabel =
    str(inputObj, 'label') ??
    str(outputObj, 'label') ??
    str(outputLineage, 'label') ??
    worker?.lineage?.label ??
    worker?.title ??
    shellInfo.label
  const promptSnippet = clipSnippet(str(inputObj, 'prompt') ?? str(inputObj, 'text'))
  const workersArr = Array.isArray(outputObj?.workers) ? outputObj.workers : undefined
  const waitBucketCount =
    (Array.isArray(outputObj?.completed) ? outputObj.completed.length : 0) +
    (Array.isArray(outputObj?.waitingOnHuman) ? outputObj.waitingOnHuman.length : 0) +
    (Array.isArray(outputObj?.stillRunning) ? outputObj.stillRunning.length : 0)
  const workersCount = workersArr?.length ?? waitBucketCount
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
        summary: taskLabel || promptSnippet || str(inputObj, 'role') || shellInfo.role || '',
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
          shellInfo.title ||
          str(inputObj, 'summary') ||
          taskLabel ||
          str(inputObj, 'op') ||
          shellInfo.op ||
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
