import { computerTool, computerVerb } from './computer'
import { isCut } from './conversation'
import { isDockedSubagentTool, targetShown } from './fold'
import { t } from './i18n'
import type { Agent } from './model'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

export function toolVerb(kind: string, name: string): string {
  switch (kind) {
    case 'shell':
      return t('Run')
    case 'read':
      return t('Read file')
    case 'edit':
      return t('Edit file')
    case 'write':
      return t('Write file')
    case 'search':
      return t('Search')
    case 'fetch':
      return t('Open page')
    case 'sub_agent':
      return t('Subagent')
    case 'workflow':
      return t('Workflow')
    case 'plan':
      return t('Update plan')
    case 'computer':
      return computerVerb(computerTool(name) ?? '')
    default:
      if (name.toLowerCase().includes('todo')) return t('Update plan')
      return name.split('__').pop() || name
  }
}

export interface ToolDetailPanel {
  key: 'input' | 'output' | 'detail'
  title: string
  text: string
}

const KNOWN_DETAIL_TYPES = new Set([
  'shell',
  'read',
  'write',
  'edit',
  'search',
  'fetch',
  'workflow',
  'sub_agent',
  'plain_text',
])

const INTERNAL_DETAIL_KEYS = new Set([
  'type',
  'orch',
  'orchActions',
  'orchWorkers',
  'orchMeta',
  'outputIsError',
  'peer',
  'subagentIds',
  'outputCut',
  'commandCut',
  'inputCut',
])

function extractMcpTextBlocks(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const texts: string[] = []
  for (const part of value) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return undefined
    const block = part as Record<string, unknown>
    if (block.type !== undefined && block.type !== 'text') return undefined
    if (typeof block.text !== 'string') return undefined
    texts.push(block.text)
  }
  const joined = texts.join('\n')
  return joined.trim() ? joined : undefined
}

function formatDetailValue(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return value.trim() ? value : undefined
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined
    return extractMcpTextBlocks(value) ?? JSON.stringify(value, null, 2)
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 0) return undefined
    if (keys.every((k) => k === 'content' || k === 'isError')) {
      const fromContent = extractMcpTextBlocks(record.content)
      if (fromContent !== undefined) return fromContent
    }
    return JSON.stringify(record, null, 2)
  }
  return String(value)
}

export function genericToolDetailPanels(tool: Tool): ToolDetailPanel[] {
  const detail = tool.detail
  const panels: ToolDetailPanel[] = []
  const inputText = formatDetailValue(detail.input)
  if (inputText !== undefined) {
    panels.push({ key: 'input', title: t('Input'), text: inputText })
  }
  const outputText = formatDetailValue(detail.output)
  const errorTrimmed = tool.error?.trim()
  if (outputText !== undefined && (!errorTrimmed || outputText.trim() !== errorTrimmed)) {
    panels.push({ key: 'output', title: t('Output'), text: outputText })
  }
  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(detail)) {
    if (INTERNAL_DETAIL_KEYS.has(k) || k === 'input' || k === 'output' || v === null || v === undefined) continue
    extra[k] = v
  }
  if (Object.keys(extra).length > 0) {
    panels.push({ key: 'detail', title: t('Detail'), text: JSON.stringify(extra, null, 2) })
  }
  return panels
}

export function hasBody(tool: Tool): boolean {
  if (tool.error !== undefined || isCut(tool)) return true
  if (!KNOWN_DETAIL_TYPES.has(tool.detailType)) {
    return genericToolDetailPanels(tool).length > 0
  }
  return Object.entries(tool.detail).some(([k, v]) => !INTERNAL_DETAIL_KEYS.has(k) && v !== null && v !== undefined)
}

export function nowDoing(
  agent: Agent,
  items: Item[],
  opts?: { dockedSubagents?: boolean },
): { kind: string; word: string; detail: string } {
  const p = agent.pending[0]
  if (p)
    return {
      kind: '',
      word: p.kind === 'question' ? t('Waiting for your answer') : t('Waiting for approval'),
      detail: p.title,
    }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'tool' && it.status === 'running') {
      if (opts?.dockedSubagents && isDockedSubagentTool(it)) continue
      const what = it.summary.trim()
        ? targetShown(it.detailType, it.summary)
        : it.detailType === 'unknown'
          ? ''
          : t('writing it…')
      return { kind: it.detailType, word: toolVerb(it.detailType, it.name), detail: what }
    }
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'reasoning') return { kind: 'thinking', word: t('Thinking'), detail: '' }
    if (it.kind === 'assistant') return { kind: 'said', word: t('Writing a reply'), detail: '' }
  }
  return { kind: '', word: '', detail: '' }
}

export interface ToolArtifact {
  summary: string
  userFacing: boolean
  requestFeedback: boolean
}

export function toolArtifactOf(d: Record<string, unknown>): ToolArtifact | null {
  const a = d.artifact as Record<string, unknown> | undefined
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null
  const summary = typeof a.summary === 'string' ? a.summary.trim() : ''
  const userFacing = a.userFacing === true
  const requestFeedback = a.requestFeedback === true
  if (!summary && !userFacing && !requestFeedback) return null
  return { summary, userFacing, requestFeedback }
}
