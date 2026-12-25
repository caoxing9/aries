import { useEffect } from 'react'
import { create } from 'zustand'
import type { ServiceClient } from '@aries/core/client'
import { session, useActive } from '@/lib/app'
import { type DiffFile, diffSetOf } from './diff'

type Json = Record<string, unknown>

export interface Changes {
  loaded: boolean
  files: DiffFile[]
  tooLarge: boolean
  error?: string
}

export const MAX_CHANGES_ENTRIES = 12

export const useChanges = create<Record<string, Changes>>(() => ({}))

const EMPTY: Changes = { loaded: false, files: [], tooLarge: false }
const changesOrder = new Set<string>()
let generation = 0

function touchCwd(cwd: string): void {
  changesOrder.delete(cwd)
  changesOrder.add(cwd)
}

function put(cwd: string, value: Partial<Changes>): void {
  touchCwd(cwd)
  useChanges.setState((s) => {
    const next: Record<string, Changes> = { ...s, [cwd]: { ...(s[cwd] ?? EMPTY), ...value } }
    let remaining = Object.keys(next).length
    for (const oldCwd of [...changesOrder]) {
      if (remaining <= MAX_CHANGES_ENTRIES) break
      if (oldCwd === watched || oldCwd === cwd) continue
      changesOrder.delete(oldCwd)
      if (oldCwd in next) {
        delete next[oldCwd]
        remaining -= 1
      }
    }
    return next
  }, true)
}

export function clearChangesCache(): void {
  generation += 1
  changesOrder.clear()
  stopHearing?.()
  stopHearing = null
  hearing = null
  watched = null
  watchers = 0
  useChanges.setState({}, true)
}

function setFrom(cwd: string, payload: Json): void {
  const d = diffSetOf(payload)
  put(cwd, { loaded: true, files: d.files, tooLarge: d.tooLarge, error: d.error })
}

let watched: string | null = null
let watchers = 0
let hearing: ServiceClient | null = null
let stopHearing: (() => void) | null = null

function subscribe(cwd: string): void {
  const client = session()?.client
  if (!client) return
  const gen = generation
  listen(client)
  client
    .request('subscribe_checkout_diff_request', { cwd, compare: { mode: 'uncommitted' } }, 120_000)
    .then((p) => {
      if (gen === generation && watched === cwd) setFrom(cwd, p)
    })
    .catch((error: Error) => {
      if (gen === generation && watched === cwd) put(cwd, { loaded: true, error: error.message })
    })
}

function listen(client: ServiceClient): void {
  if (hearing === client) return
  stopHearing?.()
  hearing = client
  const offEvent = client.onEvent((type, p) => {
    if (type !== 'checkout_diff_update') return
    const cwd = typeof p.cwd === 'string' ? p.cwd : ''
    if (cwd) setFrom(cwd, p)
  })
  let wasOpen = client.state.status === 'open'
  const offState = client.onState((state) => {
    const open = state.status === 'open'
    if (open && !wasOpen && watched) subscribe(watched)
    wasOpen = open
  })
  stopHearing = () => {
    offEvent()
    offState()
  }
}

function watch(cwd: string): () => void {
  if (watched === cwd) watchers++
  else {
    if (watched)
      session()
        ?.client.request('unsubscribe_checkout_diff_request', { subscriptionId: watched })
        .catch(() => {})
    watched = cwd
    watchers = 1
    subscribe(cwd)
  }
  return () => {
    if (watched !== cwd || --watchers > 0) return
    watched = null
    session()
      ?.client.request('unsubscribe_checkout_diff_request', { subscriptionId: cwd })
      .catch(() => {})
  }
}

export function reloadChanges(cwd: string): void {
  put(cwd, { error: undefined })
  subscribe(cwd)
}

export function useWorkspaceChanges(cwd: string | undefined): Changes {
  const host = useActive((a) => a.session)
  useEffect(() => {
    if (!cwd || !host) return
    return watch(cwd)
  }, [cwd, host])
  return useChanges((s) => (cwd ? s[cwd] : undefined)) ?? EMPTY
}
