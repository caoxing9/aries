import type { Agent, Provider, WorkerDiffStat } from './model'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

export interface ToolOrchBrief {
  actions: string[]
  primaryAction?: string
  docked: boolean
  isEvidence: boolean
  isSettle: boolean
  isError: boolean
  peer: boolean
  workerId?: string
  provider?: string
  label?: string
  role?: string
  summaryHint?: string
  workersCount?: number
  hasRunningWorker?: boolean
}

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

const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined

const str = (d: Json | undefined, k: string): string | undefined =>
  d && typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined

export function orchBriefOf(tool: Tool): ToolOrchBrief | undefined {
  const raw = obj(tool.detail.orch)
  if (!raw) return undefined
  const actions: string[] = []
  if (Array.isArray(raw.actions)) {
    for (const a of raw.actions) {
      if (typeof a === 'string' && a.trim()) {
        const lower = a.trim().toLowerCase()
        if (!actions.includes(lower)) actions.push(lower)
      }
    }
  }
  return {
    actions,
    primaryAction: str(raw, 'primaryAction')?.trim().toLowerCase(),
    docked: raw.docked === true,
    isEvidence: raw.isEvidence === true,
    isSettle: raw.isSettle === true,
    isError: raw.isError === true,
    peer: raw.peer === true,
    workerId: str(raw, 'workerId'),
    provider: str(raw, 'provider'),
    label: str(raw, 'label'),
    role: str(raw, 'role'),
    summaryHint: str(raw, 'summaryHint'),
    workersCount: typeof raw.workersCount === 'number' && raw.workersCount >= 0 ? raw.workersCount : undefined,
    hasRunningWorker: raw.hasRunningWorker === true ? true : undefined,
  }
}

export function orchestrationToolActions(tool: Tool): string[] {
  return orchBriefOf(tool)?.actions ?? []
}

export function orchestrationToolWorkerId(tool: Tool): string | undefined {
  return orchBriefOf(tool)?.workerId
}

function diffStatOf(v: unknown): WorkerDiffStat | undefined {
  const ds = obj(v)
  if (!ds) return undefined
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

export function extractOrchestrationToolWorkers(tool: Tool): ExtractedToolWorker[] {
  if (tool.status === 'failed') return []
  const brief = orchBriefOf(tool)
  if (brief?.isError || brief?.peer || brief?.isEvidence === false) return []
  if (!Array.isArray(tool.detail.orchWorkers)) return []
  const fallbackAction = brief?.primaryAction ?? brief?.actions[0]
  const out: ExtractedToolWorker[] = []
  for (const raw of tool.detail.orchWorkers) {
    const e = obj(raw)
    const workerId = str(e, 'workerId')
    if (!e || !workerId) continue
    const phase = str(e, 'phase')
    const norm = normalizeExtractedStatus(phase, str(e, 'status'))
    out.push({
      workerId,
      label: str(e, 'label'),
      provider: str(e, 'provider'),
      model: str(e, 'model'),
      role: str(e, 'role'),
      status: norm.status,
      phase,
      group: str(e, 'group'),
      isolation: str(e, 'isolation'),
      diffStat: diffStatOf(e.diffStat),
      error: str(e, 'error'),
      sourceAction: str(e, 'sourceAction') ?? fallbackAction,
      hasOutcome: typeof e.hasOutcome === 'boolean' ? e.hasOutcome : norm.hasOutcome,
    })
  }
  return out
}

export function describeOrchestrationTool(
  tool: Tool,
  providers: readonly Provider[],
  worker: Agent | undefined,
  translate: (en: string) => string,
  format: (en: string, ...args: (string | number)[]) => string,
): OrchestrationToolInfo {
  const brief = orchBriefOf(tool)
  const action = (brief?.primaryAction ?? brief?.actions[0] ?? '').toLowerCase()
  const workerId = brief?.workerId
  const providerId = brief?.provider ?? worker?.provider
  const providerLabel = providerId ? (providers.find((p) => p.id === providerId)?.label ?? providerId) : undefined
  const taskLabel = brief?.label ?? worker?.lineage?.label ?? worker?.title
  const summaryHint = brief?.summaryHint ?? ''
  const workersCount = brief?.workersCount ?? 0
  const hasRunningWorker = brief?.hasRunningWorker === true
  const workersCountText = workersCount ? format(workersCount === 1 ? '{} worker' : '{} workers', workersCount) : ''

  switch (action) {
    case 'delegate':
    case 'spawn':
      return {
        action,
        label: providerLabel ? format('Delegating to {}', providerLabel) : translate('Orchestration'),
        summary: taskLabel || summaryHint || brief?.role || '',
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
        summary: summaryHint,
        providerId,
        workerId,
      }
    }
    case 'apply':
      return {
        action,
        label: translate('Apply changes'),
        summary: taskLabel || summaryHint,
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
        summary: summaryHint || taskLabel || '',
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
        summary: summaryHint || taskLabel || '',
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
