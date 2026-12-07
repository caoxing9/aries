// Live activity & shared 1-second elapsed timer utilities for running supervised
// orchestration workers (used by SidebarWorkerTree, SessionInspector, and WorkersPanel).

import { useEffect, useRef, useState } from 'react'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'

// Single shared 1-second ticker so many concurrent running workers never spawn N intervals.
let tickTimer: ReturnType<typeof setInterval> | null = null
const tickListeners = new Set<() => void>()

function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  if (!tickTimer) {
    tickTimer = setInterval(() => {
      for (const fn of tickListeners) fn()
    }, 1000)
  }
  return () => {
    tickListeners.delete(cb)
    if (tickListeners.size === 0 && tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }
}

/** Formats elapsed seconds compactly: `4s`, `42s`, `1m 12s`. */
export function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remM = mins % 60
  return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`
}

/**
 * Subscribes to the shared 1s clock while `active` is true and returns compact elapsed text.
 * Anchors cleanly to `sinceIso` (e.g. `lastUserMessageAt || createdAt`) or the instant `active`
 * became true so mid-run `updatedAt` bumps never reset the timer back to `0s`.
 */
export function useElapsed(active: boolean, sinceIso?: string): string {
  const [, bump] = useState(0)
  const startRef = useRef<number | null>(null)

  if (active) {
    if (startRef.current === null) {
      const parsed = sinceIso ? Date.parse(sinceIso) : Number.NaN
      startRef.current = Number.isFinite(parsed) ? parsed : Date.now()
    }
  } else if (startRef.current !== null) {
    startRef.current = null
  }

  useEffect(() => {
    if (!active) return
    return subscribeTick(() => bump((n) => n + 1))
  }, [active])

  if (!active || startRef.current === null) return ''
  return formatElapsed(Math.max(0, Date.now() - startRef.current))
}

/** Extracts the last non-empty line of `text` in O(tail) without splitting the entire string. */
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

/** Extracts a crisp 1-line human-readable description of what a worker is doing right now. */
export function workerActivitySummary(worker: Agent, items?: readonly Item[]): string {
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
        if (it.kind === 'tool') {
          const line = (it.summary || it.name || '').trim()
          if (line) return line.length > 72 ? `${line.slice(0, 71)}…` : line
        }
        if (it.kind === 'assistant' && it.text) {
          const lastLine = lastNonEmptyLine(it.text)
          if (lastLine) return lastLine.length > 72 ? `${lastLine.slice(0, 71)}…` : lastLine
        }
        if (it.kind === 'reasoning' && it.text.trim()) {
          return t('Thinking…')
        }
      }
    }
    return t('Working…')
  }
  if (worker.status === 'error') {
    if (items) {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]
        if (it.kind === 'error' && it.message.trim()) return it.message.trim().slice(0, 80)
      }
    }
    return t('Failed')
  }
  if (worker.lineage?.outcome === 'interrupted' || worker.attentionReason === 'interrupted') {
    return worker.lineage?.interruptedReason?.trim().slice(0, 80) || t('Interrupted')
  }
  const diff = worker.lineage?.diffStat
  if (worker.lineage?.appliedAt) return t('Applied')
  if (worker.lineage?.settledReason === 'merged') return t('Merged')
  if (worker.lineage?.settledAt) return t('Settled')
  if (diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)) {
    return `${t('Completed')} · +${diff.additions} −${diff.deletions}`
  }
  return t('Completed')
}
