import { t, tf } from './i18n'
import { type Agent, isRunning, workerExecutionReason, workerOutcome } from './model'
import type { Item } from './timeline'

function lastNonEmptyLine(text: string): string {
  let end = text.length
  while (end > 0) {
    while (end > 0 && text.charCodeAt(end - 1) <= 32) end--
    if (end === 0) return ''
    const nl = text.lastIndexOf('\n', end - 1)
    const line = text.slice(nl + 1, end).trim()
    if (line) return line
    end = nl
  }
  return ''
}

function clampLine(line: string, max: number): string {
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function friendlyPermissionTarget(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'shell':
    case 'bash':
    case 'exec':
    case 'command':
    case 'run_command':
      return t('Run command')
    case 'apply_patch':
    case 'edit':
    case 'write':
    case 'edit_file':
    case 'write_file':
      return t('Edit files')
    case 'ask_user':
      return t('Answer question')
    default:
      return raw
  }
}

export interface ActivitySummaryOptions {
  maxLine?: number
  maxError?: number
  stopAtUser?: boolean
  includeArtifacts?: boolean
}

export function workerActivitySummary(
  worker: Agent,
  items?: readonly Item[],
  options: ActivitySummaryOptions = {},
): string {
  const maxLine = options.maxLine ?? 72
  const maxError = options.maxError ?? 80
  if (worker.pending.length > 0) {
    const perm = worker.pending[0]
    const raw = perm.title || perm.description || ''
    const what = raw ? friendlyPermissionTarget(raw) : t('Approval needed')
    return tf('Waiting approval: {}', what)
  }
  if (isRunning(worker)) {
    if (items && items.length > 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]
        if (options.stopAtUser && it.kind === 'user') break
        if (it.kind === 'tool') {
          const line = (it.summary || it.name || '').trim()
          if (line) return clampLine(line, maxLine)
        }
        if (it.kind === 'assistant' && it.text) {
          const lastLine = lastNonEmptyLine(it.text)
          if (lastLine) return clampLine(lastLine, maxLine)
        }
        if (it.kind === 'reasoning' && it.text.trim()) {
          return t('Thinking…')
        }
      }
    }
    return t('Working…')
  }
  const outcome = workerOutcome(worker)
  if (outcome === 'failed') {
    return t('Failed')
  }
  if (outcome === 'canceled') {
    return t('Stopped')
  }
  if (outcome === 'interrupted') {
    const reason = workerExecutionReason(worker)
    return reason ? clampLine(reason, maxError) : t('Interrupted')
  }
  if (worker.status === 'error') {
    if (items) {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]
        if (it.kind === 'error' && it.message.trim()) return clampLine(it.message.trim(), maxError)
      }
    }
    return t('Failed')
  }
  if (worker.lineage?.outcome === 'interrupted' || worker.attentionReason === 'interrupted') {
    const reason = workerExecutionReason(worker)
    return reason ? clampLine(reason, maxError) : t('Interrupted')
  }
  if (worker.lineage?.appliedAt) return t('Applied')
  if (worker.lineage?.settledReason === 'merged') return t('Merged')
  if (worker.lineage?.settledAt) return t('Settled')
  const diff = worker.lineage?.diffStat
  if (diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)) {
    return `${t('Completed')} · +${diff.additions} −${diff.deletions}`
  }
  if (options.includeArtifacts) {
    const artifacts = worker.lineage?.artifacts ?? []
    if (worker.lineage?.isolation === 'isolated-dir' && artifacts.length > 0) {
      return `${t('Completed')} · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`
    }
  }
  return t('Completed')
}
