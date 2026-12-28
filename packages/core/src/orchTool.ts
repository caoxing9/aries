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
  if (typeof output === 'string') {
    return extractJsonBeforeInbox(output)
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
      return extractOrchestrationOutputObject(obj.content)
    }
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
  const obj = extractOrchestrationOutputObject(output)
  return obj?.isError === true
}

export function isPeerOrchestrationOutput(detail: Json): boolean {
  if (detail.peer === true) return true
  const obj = extractOrchestrationOutputObject(detail.output)
  return obj?.peer === true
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

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        const next = segment[i + 1]
        if (next === '\n') {
          i++
          continue
        }
        if (next === '\r' && segment[i + 2] === '\n') {
          i += 2
          continue
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next
          i++
          continue
        }
      }
      if (ch === '"') quote = null
      else cur += ch
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      const next = segment[i + 1]
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && segment[i + 2] === '\n') {
        i += 2
        continue
      }
      cur += next
      i++
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur) tokens.push(cur)
  return tokens
}

function extractHeredocDelimiter(raw: string): { delim: string; stripTabs: boolean } | null {
  let i = 0
  let stripTabs = false
  if (raw[i] === '-') {
    stripTabs = true
    i++
  }
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++
  if (i >= raw.length) return null
  let delim = ''
  const first = raw[i]
  if (first === "'" || first === '"') {
    i++
    while (i < raw.length && raw[i] !== first && raw[i] !== '\n') {
      delim += raw[i]
      i++
    }
  } else {
    while (i < raw.length && !/\s/.test(raw[i]) && !';&|<>'.includes(raw[i])) {
      if (raw[i] !== '\\') delim += raw[i]
      i++
    }
  }
  return delim ? { delim, stripTabs } : null
}

function splitShellSegments(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  const heredocs: { delim: string; stripTabs: boolean }[] = []

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1]
        if (next === '\n') {
          i++
          continue
        }
        if (next === '\r' && cmd[i + 2] === '\n') {
          i += 2
          continue
        }
        cur += ch + next
        i++
        continue
      }
      if (ch === '"') quote = null
      cur += ch
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1]
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && cmd[i + 2] === '\n') {
        i += 2
        continue
      }
      cur += ch + next
      i++
    } else if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
    } else if (ch === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      cur += '<<'
      i++
      const hd = extractHeredocDelimiter(cmd.slice(i + 1))
      if (hd) heredocs.push(hd)
    } else if (ch === ';' || ch === '\n') {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      if (ch === '\n' && heredocs.length > 0) {
        const pending = heredocs.splice(0, heredocs.length)
        let pos = i + 1
        for (const hd of pending) {
          while (pos < cmd.length) {
            const nl = cmd.indexOf('\n', pos)
            const lineEnd = nl >= 0 ? nl : cmd.length
            const rawLine = cmd.slice(pos, lineEnd).replace(/\r$/, '')
            const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine
            pos = nl >= 0 ? nl + 1 : cmd.length
            if (candidate === hd.delim) break
          }
        }
        i = pos - 1
      }
    } else if (ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      i++
    } else if (ch === '|' && !cur.endsWith('>')) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      if (cmd[i + 1] === '|') i++
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh'])

function unwrapShellSegments(cmd: string, depth = 0): string[] {
  const segments = splitShellSegments(cmd)
  if (depth >= 2 || segments.length !== 1) return segments
  const tokens = tokenizeShellSegment(segments[0])
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  if (i >= tokens.length) return segments
  const base = tokens[i].split('/').pop() ?? tokens[i]
  if (!SHELL_WRAPPERS.has(base)) return segments
  i++
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok === '--') {
      i++
      break
    }
    if (tok === '-o' || tok === '+o') {
      i += 2
      continue
    }
    if (tok.startsWith('-') && tok.length > 1 && !tok.startsWith('--')) {
      const flags = tok.slice(1)
      if (/^[a-zA-Z]+$/.test(flags) && flags.includes('c')) {
        const inner = tokens[i + 1]
        if (inner && inner.trim()) return unwrapShellSegments(inner, depth + 1)
        return segments
      }
      i++
      continue
    }
    break
  }
  return segments
}

const VALUE_FLAGS = new Set([
  '--to',
  '--route',
  '--context',
  '--attach',
  '--role',
  '--isolation',
  '--group',
  '--label',
  '--effort',
  '--timeout',
  '--mode',
  '--prompt-file',
  '--parent',
  '--path',
  '--tail',
  '--offset',
  '--home',
  '--title',
  '--kind',
  '--summary',
  '--file',
  '--fallback',
  '--require',
  '--exclude',
])

const ARIES_BIN_RE = /(?:^|\/)aries(?:-service)?$/
const STANDALONE_REDIR_RE = /^(?:\d*(?:>>?|<<-?|<>)|&>>?)$/
const ATTACHED_REDIR_RE = /^(?:\d*(?:>>?|<<-?|<>)|&>>?)/

interface ParsedShellCommand {
  action: string
  op?: string
  to?: string
  label?: string
  role?: string
  group?: string
  title?: string
  workerId?: string
  workerIds: string[]
  hasAllOrGroup?: boolean
  hasDynamicTarget?: boolean
}

const EMPTY_SHELL_CMD: ParsedShellCommand = { action: '', workerIds: [] }
const ACTIVE_SHELL_ACTION_SET = new Set(['delegate', 'spawn', 'wait'])
const EVIDENCE_SHELL_ACTION_SET = new Set(['delegate', 'spawn', 'wait', 'send', 'read', 'apply'])

function parseShellSegment(segment: string): ParsedShellCommand | null {
  const tokens = tokenizeShellSegment(segment)
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  if (i >= tokens.length || !ARIES_BIN_RE.test(tokens[i])) return null
  i++
  const group = tokens[i]
  if (group !== 'delegate' && group !== 'worker' && group !== 'board') return null
  i++
  let to: string | undefined
  let label: string | undefined
  let role: string | undefined
  let wakeGroup: string | undefined
  let title: string | undefined
  let hasList = false
  let hasHelp = false
  let hasAll = false
  const words: string[] = []
  while (i < tokens.length) {
    const tok = tokens[i]
    if (STANDALONE_REDIR_RE.test(tok)) {
      i += 2
      continue
    }
    if (ATTACHED_REDIR_RE.test(tok)) {
      i++
      continue
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const flag = eq > 0 ? tok.slice(0, eq) : tok
      const val = eq > 0 ? tok.slice(eq + 1) : VALUE_FLAGS.has(flag) ? tokens[++i] : undefined
      if (flag === '--to') to = val
      else if (flag === '--label') label = val
      else if (flag === '--role') role = val
      else if (flag === '--group') wakeGroup = val
      else if (flag === '--title') title = val
      else if (flag === '--list') hasList = true
      else if (flag === '--help') hasHelp = true
      else if (flag === '--all') hasAll = true
      i++
      continue
    }
    if (tok.startsWith('-') && tok.length > 1) {
      if (tok === '-h') hasHelp = true
      i++
      continue
    }
    words.push(tok)
    i++
  }
  if (hasHelp) {
    return { action: 'help', workerIds: [] }
  }
  if (group === 'delegate' && hasList) {
    return { action: 'targets', workerIds: [] }
  }
  const sub = group === 'worker' || group === 'board' ? (words[0] ?? '') : ''
  const rest = group === 'worker' ? words.slice(1) : []
  const rawTargets =
    group === 'worker' && (sub === 'wait' || sub === 'status' || sub === 'list')
      ? rest
      : group === 'worker' && rest[0]
        ? [rest[0]]
        : []
  const workerIds: string[] = []
  let hasDynamicTarget = false
  for (const t of rawTargets) {
    if (CLI_WORKER_ID_RE.test(t)) workerIds.push(t)
    else hasDynamicTarget = true
  }
  return {
    action: (group === 'worker' ? sub || 'status' : group).toLowerCase(),
    op: group === 'board' ? sub || undefined : undefined,
    to,
    label,
    role,
    group: wakeGroup,
    title,
    workerId: workerIds[0],
    workerIds,
    hasAllOrGroup: hasAll || !!wakeGroup || hasDynamicTarget,
    hasDynamicTarget,
  }
}

function parseShellCommands(cmd: string): ParsedShellCommand[] {
  const out: ParsedShellCommand[] = []
  for (const segment of unwrapShellSegments(cmd)) {
    const parsed = parseShellSegment(segment)
    if (parsed) out.push(parsed)
  }
  return out
}

function shellActionPriority(action: string): number {
  if (ACTIVE_SHELL_ACTION_SET.has(action)) return 3
  if (EVIDENCE_SHELL_ACTION_SET.has(action)) return 2
  return action ? 1 : 0
}

function parseShellCommand(cmd: string): ParsedShellCommand {
  const cmds = parseShellCommands(cmd)
  if (cmds.length === 0) return EMPTY_SHELL_CMD
  let best = cmds[0]
  let bestPrio = shellActionPriority(best.action)
  for (let i = 1; i < cmds.length; i++) {
    const prio = shellActionPriority(cmds[i].action)
    if (prio > bestPrio) {
      best = cmds[i]
      bestPrio = prio
    }
  }
  if (cmds.length === 1) return best
  const mergedWorkerIds: string[] = []
  const sourceCmds = bestPrio >= 2 ? cmds.filter((c) => EVIDENCE_SHELL_ACTION_SET.has(c.action)) : [best]
  for (const c of sourceCmds) {
    for (const wid of c.workerIds) {
      if (wid && !mergedWorkerIds.includes(wid)) mergedWorkerIds.push(wid)
    }
  }
  return {
    ...best,
    workerId: mergedWorkerIds[0] ?? best.workerId,
    workerIds: mergedWorkerIds,
  }
}

export function shellOrchestrationActions(cmd: string): string[] {
  return parseShellCommands(cmd)
    .map((c) => c.action)
    .filter(Boolean)
}

export function shellOrchestrationAction(cmd: string): string {
  return parseShellCommand(cmd).action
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
  sourceAction?: string,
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
    sourceAction: str(e, 'sourceAction') ?? sourceAction,
    hasOutcome,
  }
}

function outputTextOf(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    return output
      .map((part) =>
        part && typeof part === 'object' && typeof (part as Json).text === 'string' ? (part as Json).text : '',
      )
      .filter(Boolean)
      .join('\n')
  }
  if (output && typeof output === 'object') {
    const obj = output as Json
    if (Array.isArray(obj.content)) return outputTextOf(obj.content)
    if (typeof obj.text === 'string') return obj.text
  }
  return ''
}

const CLI_WORKER_ID_RE = /^[A-Za-z0-9_-]+$/
const CLI_WAIT_PHASES = new Set(['completed', 'failed', 'interrupted', 'canceled', 'idle', 'error'])
const CLI_READ_STATUSES = new Set([
  'idle',
  'running',
  'initializing',
  'error',
  'failed',
  'interrupted',
  'canceled',
  'completed',
])

function parseCliWaitActiveLine(line: string): ExtractedToolWorker | null {
  if (line.startsWith('[waiting_human] ')) {
    const rest = line.slice('[waiting_human] '.length)
    const needsAt = rest.indexOf(') needs approval:')
    const before =
      needsAt >= 0 ? rest.slice(0, needsAt) : rest.trimEnd().endsWith(')') ? rest.trimEnd().slice(0, -1) : ''
    if (!before) return null
    const sep = before.lastIndexOf(' (')
    if (sep <= 0) return null
    const label = before.slice(0, sep).trim()
    const workerId = before.slice(sep + 2).trim()
    if (!label || !CLI_WORKER_ID_RE.test(workerId)) return null
    return {
      workerId,
      label,
      phase: 'waiting_human',
      status: 'waiting',
      sourceAction: 'wait',
      hasOutcome: false,
    }
  }
  if (line.startsWith('[running] ')) {
    const rest = line.slice('[running] '.length).trimEnd()
    if (!rest.endsWith(')')) return null
    const before = rest.slice(0, -1)
    const sep = before.lastIndexOf(' (')
    if (sep <= 0) return null
    const label = before.slice(0, sep).trim()
    const workerId = before.slice(sep + 2).trim()
    if (!label || !CLI_WORKER_ID_RE.test(workerId)) return null
    return {
      workerId,
      label,
      phase: 'running',
      status: 'running',
      sourceAction: 'wait',
      hasOutcome: false,
    }
  }
  return null
}

function parseCliWaitCompletedLine(line: string): ExtractedToolWorker | null {
  if (!line.startsWith('[')) return null
  const close = line.indexOf(']')
  if (close <= 1 || line[close + 1] !== ' ') return null
  const rawPhase = line.slice(1, close).trim()
  const lowerPhase = rawPhase.toLowerCase()
  if (!CLI_WAIT_PHASES.has(lowerPhase)) return null
  const after = line.slice(close + 2).trim()
  const dotAt = after.lastIndexOf(' · ')
  if (dotAt <= 0) return null
  const workerId = after.slice(dotAt + 3).trim()
  if (!CLI_WORKER_ID_RE.test(workerId)) return null
  const left = after.slice(0, dotAt).trim()
  if (!left.endsWith(')')) return null
  const withoutClose = left.slice(0, -1)
  const sep = withoutClose.lastIndexOf(' (')
  if (sep <= 0) return null
  const label = withoutClose.slice(0, sep).trim()
  const provider = withoutClose.slice(sep + 2).trim()
  if (!label || provider.includes('(') || provider.includes(')') || /\s/.test(provider)) return null
  const canonicalPhase = lowerPhase === 'idle' ? 'completed' : lowerPhase === 'error' ? 'failed' : lowerPhase
  const norm = normalizeExtractedStatus(canonicalPhase, undefined)
  return {
    workerId,
    label,
    provider: provider || undefined,
    phase: canonicalPhase,
    status: norm.status ?? 'completed',
    sourceAction: 'wait',
    hasOutcome: true,
  }
}

interface CliActionFilter {
  hasExplicitActions: boolean
  actions: Set<string>
  waitAllOrGroup: boolean
  waitIds: Set<string>
  readDynamic: boolean
  readIds: Set<string>
  sendDynamic: boolean
  sendIds: Set<string>
  applyDynamic: boolean
  applyIds: Set<string>
}

function buildCliActionFilter(action: string, shellCmds: readonly ParsedShellCommand[]): CliActionFilter {
  const actions = new Set<string>()
  const waitIds = new Set<string>()
  const readIds = new Set<string>()
  const sendIds = new Set<string>()
  const applyIds = new Set<string>()
  let waitAllOrGroup = false
  let readDynamic = false
  let sendDynamic = false
  let applyDynamic = false
  for (const cmd of shellCmds) {
    if (!cmd.action) continue
    actions.add(cmd.action)
    if (cmd.action === 'wait') {
      if (cmd.hasAllOrGroup || cmd.hasDynamicTarget || cmd.workerIds.length === 0) waitAllOrGroup = true
      for (const id of cmd.workerIds) waitIds.add(id)
    } else if (cmd.action === 'read') {
      if (cmd.hasDynamicTarget || cmd.workerIds.length === 0) readDynamic = true
      for (const id of cmd.workerIds) readIds.add(id)
    } else if (cmd.action === 'send') {
      if (cmd.hasDynamicTarget || cmd.workerIds.length === 0) sendDynamic = true
      for (const id of cmd.workerIds) sendIds.add(id)
    } else if (cmd.action === 'apply') {
      if (cmd.hasDynamicTarget || cmd.workerIds.length === 0) applyDynamic = true
      for (const id of cmd.workerIds) applyIds.add(id)
    }
  }
  if (actions.size === 0 && action) actions.add(action)
  return {
    hasExplicitActions: actions.size > 0,
    actions,
    waitAllOrGroup,
    waitIds,
    readDynamic,
    readIds,
    sendDynamic,
    sendIds,
    applyDynamic,
    applyIds,
  }
}

function extractWorkersFromCliText(
  text: string,
  action: string,
  shellCmds: readonly ParsedShellCommand[] = [],
): ExtractedToolWorker[] {
  const out: ExtractedToolWorker[] = []
  const byId = new Map<string, number>()
  const push = (w: ExtractedToolWorker) => {
    if (!w.workerId) return
    const existingIdx = byId.get(w.workerId)
    if (existingIdx !== undefined) {
      const prev = out[existingIdx]
      const upgradeAction =
        w.sourceAction && (w.hasOutcome || prev.sourceAction === 'send' || !prev.sourceAction)
          ? w.sourceAction
          : prev.sourceAction
      out[existingIdx] = {
        ...prev,
        label: w.label ?? prev.label,
        provider: w.provider ?? prev.provider,
        model: w.model ?? prev.model,
        role: w.role ?? prev.role,
        group: w.group ?? prev.group,
        isolation: w.isolation ?? prev.isolation,
        diffStat: w.diffStat ?? prev.diffStat,
        error: w.error ?? prev.error,
        status: w.hasOutcome ? (w.status ?? prev.status) : prev.hasOutcome ? prev.status : (w.status ?? prev.status),
        phase: w.hasOutcome ? (w.phase ?? prev.phase) : prev.hasOutcome ? prev.phase : (w.phase ?? prev.phase),
        sourceAction: upgradeAction,
        hasOutcome: prev.hasOutcome || w.hasOutcome,
      }
      return
    }
    byId.set(w.workerId, out.length)
    out.push(w)
  }
  const body = text.includes('\n\n[Aries Inbox') ? text.slice(0, text.indexOf('\n\n[Aries Inbox')) : text
  const filter = buildCliActionFilter(action, shellCmds)
  const allowAction = (name: string) => !filter.hasExplicitActions || filter.actions.has(name)
  const allowId = (dynamic: boolean, allowed: Set<string>, id: string) =>
    dynamic || allowed.size === 0 || allowed.has(id)

  const lines = body.split('\n')
  const delRe = /^Delegated worker (\S+)\s+\(([^/\n)]+?)\s*\/\s*([^,\n)]+)/
  const sentRe = /^Sent to worker (\S+)\s+\(/
  const appliedRe = /^Applied worker (\S+)/
  const readRe = /^Worker (\S+)\s+\(([^/\n)]+?)\s*\/\s*([^)\n]+)\)\s+\[([^\]]+)\]/

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim()) continue

    if (allowAction('delegate') || allowAction('spawn')) {
      const dm = delRe.exec(line)
      if (dm && CLI_WORKER_ID_RE.test(dm[1])) {
        const model = dm[3].trim()
        push({
          workerId: dm[1].trim(),
          provider: dm[2].trim(),
          model: model && model !== 'default' ? model : undefined,
          sourceAction: 'delegate',
          hasOutcome: false,
        })
        continue
      }
    }
    if (allowAction('wait')) {
      const wd = parseCliWaitCompletedLine(line)
      if (wd) {
        if (allowId(filter.waitAllOrGroup, filter.waitIds, wd.workerId)) push(wd)
        continue
      }
      const wa = parseCliWaitActiveLine(line)
      if (wa) {
        if (allowId(filter.waitAllOrGroup, filter.waitIds, wa.workerId)) push(wa)
        continue
      }
    }
    if (allowAction('send')) {
      const sm = sentRe.exec(line)
      if (sm && CLI_WORKER_ID_RE.test(sm[1]) && allowId(filter.sendDynamic, filter.sendIds, sm[1].trim())) {
        push({ workerId: sm[1].trim(), sourceAction: 'send', hasOutcome: false })
        continue
      }
    }
    if (allowAction('apply')) {
      const am = appliedRe.exec(line)
      if (am && CLI_WORKER_ID_RE.test(am[1]) && allowId(filter.applyDynamic, filter.applyIds, am[1].trim())) {
        push({ workerId: am[1].trim(), sourceAction: 'apply', hasOutcome: false })
        continue
      }
    }
    if (allowAction('read')) {
      const rm = readRe.exec(line)
      if (rm && CLI_WORKER_ID_RE.test(rm[1])) {
        const workerId = rm[1].trim()
        const status = rm[4].trim()
        if (!CLI_READ_STATUSES.has(status.toLowerCase()) || !allowId(filter.readDynamic, filter.readIds, workerId))
          continue
        const model = rm[3].trim()
        const norm = normalizeExtractedStatus(undefined, status)
        push({
          workerId,
          provider: rm[2].trim(),
          model: model && model !== 'default' ? model : undefined,
          status: norm.status,
          sourceAction: 'read',
          hasOutcome: norm.hasOutcome,
        })
      }
    }
  }
  return out
}

function stripJsonArrayField(text: string, fieldToken: string): string {
  let out = text
  let searchFrom = 0
  while (searchFrom < out.length) {
    const at = out.indexOf(fieldToken, searchFrom)
    if (at < 0) return out
    let i = at + fieldToken.length
    while (i < out.length && (out[i] === ' ' || out[i] === '\t' || out[i] === '\n' || out[i] === '\r')) i++
    if (out[i] !== ':') {
      searchFrom = at + fieldToken.length
      continue
    }
    i++
    while (i < out.length && (out[i] === ' ' || out[i] === '\t' || out[i] === '\n' || out[i] === '\r')) i++
    if (out[i] !== '[') {
      searchFrom = i
      continue
    }
    let depth = 0
    let inStr = false
    let esc = false
    let end = out.length
    for (; i < out.length; i++) {
      const ch = out[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) {
          end = i + 1
          break
        }
      }
    }
    out = `${out.slice(0, at)}${out.slice(end)}`
    searchFrom = at
  }
  return out
}

function extractWorkersFromTruncatedJson(text: string, action: string): ExtractedToolWorker[] {
  const cutMarker = text.indexOf('\n…\n')
  const head = cutMarker >= 0 ? text.slice(0, cutMarker) : text
  const sanitized = stripJsonArrayField(head, '"pendingInbox"')
  const out: ExtractedToolWorker[] = []
  const seen = new Set<string>()
  const re = /"workerId"\s*:\s*"([A-Za-z0-9_-]+)"/g
  for (let m = re.exec(sanitized); m; m = re.exec(sanitized)) {
    const workerId = m[1]
    if (seen.has(workerId)) continue
    seen.add(workerId)
    out.push({ workerId, sourceAction: action || undefined, hasOutcome: false })
  }
  return out
}

type StreamPiece = { kind: 'text'; text: string } | { kind: 'json'; obj: Json }

function splitStreamPieces(raw: string): StreamPiece[] {
  const body = raw.includes('\n\n[Aries Inbox') ? raw.slice(0, raw.indexOf('\n\n[Aries Inbox')) : raw
  const pieces: StreamPiece[] = []
  let cursor = 0
  let i = 0
  while (i < body.length) {
    const atLineStart = i === 0 || body[i - 1] === '\n'
    if (atLineStart) {
      let j = i
      while (j < body.length && (body[j] === ' ' || body[j] === '\t')) j++
      if (body[j] === '{') {
        let depth = 0
        let inStr = false
        let esc = false
        let end = -1
        for (let k = j; k < body.length; k++) {
          const ch = body[k]
          if (inStr) {
            if (esc) esc = false
            else if (ch === '\\') esc = true
            else if (ch === '"') inStr = false
            continue
          }
          if (ch === '"') inStr = true
          else if (ch === '{') depth++
          else if (ch === '}') {
            depth--
            if (depth === 0) {
              end = k
              break
            }
          }
        }
        if (end > j) {
          const parsed = parseJsonObject(body.slice(j, end + 1))
          if (parsed) {
            if (i > cursor) {
              const before = body.slice(cursor, i)
              if (before.trim()) pieces.push({ kind: 'text', text: before })
            }
            pieces.push({ kind: 'json', obj: parsed })
            cursor = end + 1
            i = end + 1
            continue
          }
        }
      }
    }
    const nl = body.indexOf('\n', i)
    if (nl < 0) break
    i = nl + 1
  }
  if (cursor < body.length) {
    const tail = body.slice(cursor)
    if (tail.trim()) pieces.push({ kind: 'text', text: tail })
  }
  return pieces
}

function mergeExtractedWorker(prev: ExtractedToolWorker, next: ExtractedToolWorker): ExtractedToolWorker {
  const upgradeAction =
    next.sourceAction && (next.hasOutcome || prev.sourceAction === 'send' || !prev.sourceAction)
      ? next.sourceAction
      : prev.sourceAction
  const nextStatus = next.hasOutcome
    ? (next.status ?? prev.status)
    : prev.hasOutcome
      ? prev.status
      : (next.status ?? prev.status)
  const nextPhase = next.hasOutcome
    ? (next.phase ?? prev.phase)
    : prev.hasOutcome
      ? prev.phase
      : (next.phase ?? prev.phase)
  const nextError =
    next.hasOutcome && next.status !== 'failed' && next.status !== 'interrupted'
      ? undefined
      : (next.error ?? prev.error)
  return {
    ...prev,
    label: next.label ?? prev.label,
    provider: next.provider ?? prev.provider,
    model: next.model ?? prev.model,
    role: next.role ?? prev.role,
    group: next.group ?? prev.group,
    isolation: next.isolation ?? prev.isolation,
    diffStat: next.diffStat ?? prev.diffStat,
    error: nextError,
    status: nextStatus,
    phase: nextPhase,
    sourceAction: upgradeAction,
    hasOutcome: prev.hasOutcome || next.hasOutcome,
  }
}

function allowWorkerByCliFilter(w: ExtractedToolWorker, filter: CliActionFilter): boolean {
  if (!filter.hasExplicitActions) return true
  const act = (w.sourceAction ?? '').toLowerCase()
  const allowId = (dynamic: boolean, allowed: Set<string>, id: string) =>
    dynamic || allowed.size === 0 || allowed.has(id)
  if (act === 'wait') return filter.actions.has('wait') && allowId(filter.waitAllOrGroup, filter.waitIds, w.workerId)
  if (act === 'read') return filter.actions.has('read') && allowId(filter.readDynamic, filter.readIds, w.workerId)
  if (act === 'send') return filter.actions.has('send') && allowId(filter.sendDynamic, filter.sendIds, w.workerId)
  if (act === 'apply') return filter.actions.has('apply') && allowId(filter.applyDynamic, filter.applyIds, w.workerId)
  if (act === 'delegate' || act === 'spawn') return filter.actions.has('delegate') || filter.actions.has('spawn')
  if (filter.actions.has('wait') && allowId(filter.waitAllOrGroup, filter.waitIds, w.workerId)) return true
  if (filter.actions.has('read') && allowId(filter.readDynamic, filter.readIds, w.workerId)) return true
  if (filter.actions.has('send') && allowId(filter.sendDynamic, filter.sendIds, w.workerId)) return true
  if (filter.actions.has('apply') && allowId(filter.applyDynamic, filter.applyIds, w.workerId)) return true
  return filter.actions.has('delegate') || filter.actions.has('spawn')
}

function extractWorkersFromJsonObject(
  obj: Json,
  fallbackAction?: string,
  cliFilter?: CliActionFilter,
): ExtractedToolWorker[] {
  if (obj.isError === true || obj.peer === true) return []
  const inferred = inferOrchestrationActionFromOutput(obj) ?? fallbackAction
  const out: ExtractedToolWorker[] = []
  const push = (w: ExtractedToolWorker | null) => {
    if (!w) return
    if (cliFilter && !allowWorkerByCliFilter(w, cliFilter)) return
    out.push(w)
  }
  if (Array.isArray(obj.completed)) {
    for (const entry of obj.completed) {
      push(workerFromJsonEntry(entry, 'wait', true))
    }
  }
  if (Array.isArray(obj.waitingOnHuman)) {
    for (const entry of obj.waitingOnHuman) {
      const parsed = workerFromJsonEntry(entry, 'wait', false)
      if (parsed) push({ ...parsed, status: 'waiting', phase: 'waiting_human', hasOutcome: false })
    }
  }
  if (Array.isArray(obj.stillRunning)) {
    for (const entry of obj.stillRunning) {
      const parsed = workerFromJsonEntry(entry, 'wait', false)
      if (parsed) push({ ...parsed, status: parsed.status ?? 'running', hasOutcome: false })
    }
  }
  if (
    !Array.isArray(obj.completed) &&
    !Array.isArray(obj.waitingOnHuman) &&
    !Array.isArray(obj.stillRunning) &&
    !Array.isArray(obj.workers) &&
    !Array.isArray(obj.providers) &&
    typeof obj.boardId !== 'string' &&
    obj.cleaned !== true &&
    obj.canceled !== true &&
    !(typeof obj.baseSha === 'string' && Array.isArray(obj.files)) &&
    !(typeof obj.runDir === 'string' && Array.isArray(obj.artifacts))
  ) {
    push(workerFromJsonEntry(obj, inferred, false))
  }
  return out
}

const EVIDENCE_ACTIONS = new Set(['delegate', 'spawn', 'wait', 'send', 'read', 'apply'])

export function extractOrchestrationToolWorkers(tool: Tool): ExtractedToolWorker[] {
  const isShell = isShellDetail(tool)
  if (
    tool.status === 'failed' ||
    tool.detail.outputIsError === true ||
    (!isShell && isOrchestrationToolErrorOutput(tool.detail.output))
  ) {
    return []
  }
  const inputObj = extractOrchestrationInputObject(tool.detail)
  const outputObj = extractOrchestrationOutputObject(tool.detail.output)
  const shellCmd = isShell ? (str(tool.detail, 'command') ?? tool.summary) : ''
  const shellCmds = shellCmd ? parseShellCommands(shellCmd) : []
  const shellInfo = shellCmd ? parseShellCommand(shellCmd) : EMPTY_SHELL_CMD
  const isMultiShell = isShell && shellCmds.length > 1
  if (!isMultiShell && (tool.detail.peer === true || outputObj?.isError === true || outputObj?.peer === true)) {
    return []
  }
  const action = (
    isShell
      ? shellInfo.action || orchestrationToolAction(tool.detail) || ''
      : orchestrationToolAction(tool.detail) || shellInfo.action || ''
  ).toLowerCase()
  if (action && !EVIDENCE_ACTIONS.has(action)) return []

  const results: ExtractedToolWorker[] = []
  const byId = new Map<string, number>()
  const add = (w: ExtractedToolWorker) => {
    const existing = w.workerId ? byId.get(w.workerId) : undefined
    if (existing !== undefined) {
      results[existing] = mergeExtractedWorker(results[existing], w)
      return
    }
    if (w.workerId) byId.set(w.workerId, results.length)
    results.push(w)
  }

  const preExtracted = tool.detail.orchWorkers
  if (Array.isArray(preExtracted)) {
    for (const raw of preExtracted) {
      const parsed = workerFromJsonEntry(raw, action || undefined)
      if (parsed) add(parsed)
    }
  }

  const rawOutput = tool.detail.output
  const isDirectStructuredObj =
    !!rawOutput &&
    typeof rawOutput === 'object' &&
    !Array.isArray(rawOutput) &&
    !Array.isArray((rawOutput as Json).content) &&
    typeof (rawOutput as Json).text !== 'string'

  if (results.length === 0 && isDirectStructuredObj && outputObj) {
    for (const w of extractWorkersFromJsonObject(outputObj, action || undefined)) add(w)
  }

  if (results.length === 0 && !isDirectStructuredObj) {
    const rawText = outputTextOf(rawOutput)
    if (rawText) {
      const scanText =
        typeof tool.detail.outputCut === 'number' && rawText.includes('\n…\n')
          ? rawText.slice(0, rawText.indexOf('\n…\n'))
          : rawText
      const pieces = splitStreamPieces(scanText)
      const cliFilter = isShell ? buildCliActionFilter(action, shellCmds) : undefined
      let sawJsonObject = false
      for (const piece of pieces) {
        if (piece.kind === 'text') {
          for (const w of extractWorkersFromCliText(piece.text, action, shellCmds)) add(w)
        } else {
          sawJsonObject = true
          for (const w of extractWorkersFromJsonObject(piece.obj, action || undefined, cliFilter)) add(w)
        }
      }
      if (
        results.length === 0 &&
        !sawJsonObject &&
        action &&
        EVIDENCE_ACTIONS.has(action) &&
        (typeof tool.detail.outputCut === 'number' || rawText.includes('"workerId"'))
      ) {
        for (const w of extractWorkersFromTruncatedJson(rawText, action)) add(w)
      }
    }
  }

  const inputTo = str(inputObj, 'to') ?? shellInfo.to
  const inputProvider = inputTo ? inputTo.split(':')[0]?.trim() : undefined
  const inputLabel = str(inputObj, 'label') ?? shellInfo.label
  const inputRole = str(inputObj, 'role') ?? shellInfo.role
  const inputGroup = str(inputObj, 'group') ?? str(inputObj, 'wakeGroupId') ?? shellInfo.group

  if (results.length === 1 && (action === 'delegate' || action === 'spawn')) {
    const only = results[0]
    results[0] = {
      ...only,
      label: only.label ?? inputLabel,
      provider: only.provider ?? inputProvider,
      role: only.role ?? inputRole,
      group: only.group ?? inputGroup,
    }
  }

  if (results.length === 0) {
    const inputWorkerIds: string[] = []
    const pushInputId = (raw: string | undefined) => {
      const id = raw?.trim()
      if (id && CLI_WORKER_ID_RE.test(id) && !inputWorkerIds.includes(id)) {
        inputWorkerIds.push(id)
      }
    }
    pushInputId(str(inputObj, 'workerId') ?? shellInfo.workerId)
    if (Array.isArray(inputObj?.workerIds)) {
      for (const id of inputObj.workerIds) {
        if (typeof id === 'string') pushInputId(id)
      }
    }
    for (const id of shellInfo.workerIds) {
      pushInputId(id)
    }
    for (const workerId of inputWorkerIds) {
      add({
        workerId,
        label: inputLabel,
        provider: inputProvider,
        role: inputRole,
        group: inputGroup,
        sourceAction: action || undefined,
        hasOutcome: false,
      })
    }
  }

  return results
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
  const extracted = extractOrchestrationToolWorkers(tool)
  return extracted[0]?.workerId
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
    : EMPTY_SHELL_CMD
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
