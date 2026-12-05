// Live activity & shared 1-second elapsed timer utilities for running supervised
// orchestration workers on mobile (aligned with desktop's activity.ts).

import { useEffect, useRef, useState } from 'react'
import { t, tf } from '@aries/core/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { useActive } from '@/lib/app'

// Single shared 1-second ticker so many concurrent running workers never spawn N intervals.
// It only runs while the app is in front: backgrounded it stops, and coming back it ticks
// once at once (so every clock catches up) and resumes.
let tickTimer: ReturnType<typeof setInterval> | null = null
const tickListeners = new Set<() => void>()
let tickForeground = true
let releaseForeground: (() => void) | null = null

function fireTick(): void {
  for (const fn of tickListeners) fn()
}

function startTick(): void {
  if (!tickTimer && tickForeground && tickListeners.size > 0) tickTimer = setInterval(fireTick, 1000)
}

function stopTick(): void {
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

function watchForeground(): void {
  if (releaseForeground) return
  tickForeground = useActive.getState().foreground
  releaseForeground = useActive.subscribe((state, before) => {
    if (state.foreground === before.foreground) return
    tickForeground = state.foreground
    if (!tickForeground) {
      stopTick()
      return
    }
    startTick()
    fireTick()
  })
}

export function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  watchForeground()
  startTick()
  return () => {
    tickListeners.delete(cb)
    if (tickListeners.size === 0) {
      stopTick()
      releaseForeground?.()
      releaseForeground = null
    }
  }
}

/** Formats elapsed milliseconds compactly: `4s`, `42s`, `1m 12s`. */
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
 * Anchors cleanly to `sinceIso` (e.g. `lastUserMessageAt || createdAt`) and re-anchors whenever
 * `anchorKey` or `sinceIso` changes (e.g. featured worker switching or starting a follow-up turn).
 */
export function useElapsed(active: boolean, sinceIso?: string, anchorKey?: string): string {
  const [, bump] = useState(0)
  const startRef = useRef<number | null>(null)
  const keyRef = useRef<string | null>(null)

  const currentKey = `${anchorKey ?? ''}|${sinceIso ?? ''}`
  if (active) {
    if (startRef.current === null || keyRef.current !== currentKey) {
      const parsed = sinceIso ? Date.parse(sinceIso) : Number.NaN
      startRef.current = Number.isFinite(parsed) ? parsed : Date.now()
      keyRef.current = currentKey
    }
  } else if (startRef.current !== null) {
    startRef.current = null
    keyRef.current = null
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

function clampLine(line: string, max = 68): string {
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
        // Stop at the current turn boundary so a follow-up prompt never surfaces stale prior-turn activity.
        if (it.kind === 'user') break
        if (it.kind === 'tool') {
          const line = (it.summary || it.name || '').trim()
          if (line) return clampLine(line)
        }
        if (it.kind === 'assistant' && it.text) {
          const lastLine = lastNonEmptyLine(it.text)
          if (lastLine) return clampLine(lastLine)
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
        if (it.kind === 'error' && it.message.trim()) return clampLine(it.message.trim(), 76)
      }
    }
    return t('Failed')
  }
  if (worker.lineage?.outcome === 'interrupted' || worker.attentionReason === 'interrupted') {
    return clampLine(worker.lineage?.interruptedReason?.trim() || t('Interrupted'), 76)
  }
  if (worker.lineage?.appliedAt) return t('Applied')
  if (worker.lineage?.settledReason === 'merged') return t('Merged')
  if (worker.lineage?.settledAt) return t('Settled')
  const diff = worker.lineage?.diffStat
  if (diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)) {
    return `${t('Completed')} · +${diff.additions} −${diff.deletions}`
  }
  const artifacts = worker.lineage?.artifacts ?? []
  if (worker.lineage?.isolation === 'isolated-dir' && artifacts.length > 0) {
    return `${t('Completed')} · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`
  }
  return t('Completed')
}
