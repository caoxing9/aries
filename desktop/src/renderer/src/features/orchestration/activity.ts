// Live activity & shared 1-second elapsed timer utilities for running supervised
// orchestration workers (used by SidebarWorkerTree, SessionInspector, and WorkersPanel).

import { useEffect, useState } from 'react'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'

// Single shared 1-second ticker so many concurrent running workers never spawn N intervals.
let tickNow = Date.now()
let tickTimer: ReturnType<typeof setInterval> | null = null
const tickListeners = new Set<() => void>()

function subscribeTick(cb: () => void): () => void {
  tickListeners.add(cb)
  if (!tickTimer) {
    tickNow = Date.now()
    tickTimer = setInterval(() => {
      tickNow = Date.now()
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

/** Subscribes to the shared 1s clock while `active` is true and returns compact elapsed text. */
export function useElapsed(active: boolean, sinceIso?: string): string {
  const [, bump] = useState(0)
  const [fallbackStart] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    return subscribeTick(() => bump((n) => n + 1))
  }, [active])

  if (!active) return ''
  const parsed = sinceIso ? Date.parse(sinceIso) : Number.NaN
  const start = Number.isFinite(parsed) ? parsed : fallbackStart
  return formatElapsed(Math.max(0, tickNow - start))
}

/** Extracts a crisp 1-line human-readable description of what a worker is doing right now. */
export function workerActivitySummary(worker: Agent, items?: readonly Item[]): string {
  if (worker.pending.length > 0) {
    const perm = worker.pending[0]
    const what = perm.title || perm.description || t('Approval needed')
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
        if (it.kind === 'assistant' && it.text.trim()) {
          const lastLine = it.text
            .trim()
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .pop()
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
  const diff = worker.lineage?.diffStat
  if (worker.lineage?.appliedAt) return t('Applied')
  if (diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)) {
    return `${t('Completed')} · +${diff.additions} −${diff.deletions}`
  }
  return t('Completed')
}
