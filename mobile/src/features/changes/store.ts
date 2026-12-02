// A workspace's uncommitted changes, live while a page shows them: the
// service is asked to watch the checkout (`subscribe_checkout_diff_request`)
// and sends it again as it changes (`checkout_diff_update`); the list and a
// file's diff read the same answer. As the Mac app's `features/review/store.ts`.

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

export const useChanges = create<Record<string, Changes>>(() => ({}))

const EMPTY: Changes = { loaded: false, files: [], tooLarge: false }

function put(cwd: string, value: Partial<Changes>): void {
  useChanges.setState((s) => ({ [cwd]: { ...(s[cwd] ?? EMPTY), ...value } }))
}

function setFrom(cwd: string, payload: Json): void {
  const d = diffSetOf(payload)
  put(cwd, { loaded: true, files: d.files, tooLarge: d.tooLarge, error: d.error })
}

/** The checkout watched (one at a time, as the service has it), and by how many pages. */
let watched: string | null = null
let watchers = 0
/** The client the events are heard on. */
let hearing: ServiceClient | null = null
let stopHearing: (() => void) | null = null

function subscribe(cwd: string): void {
  const client = session()?.client
  if (!client) return
  listen(client)
  client
    .request('subscribe_checkout_diff_request', { cwd, compare: { mode: 'uncommitted' } }, 120_000)
    .then((p) => {
      if (watched === cwd) setFrom(cwd, p)
    })
    .catch((error: Error) => {
      if (watched === cwd) put(cwd, { loaded: true, error: error.message })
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
  // Connected again: the service forgot what it watched.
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

/** Asks for the changes again (pull to refresh). */
export function reloadChanges(cwd: string): void {
  put(cwd, { error: undefined })
  subscribe(cwd)
}

/** `cwd`'s changes, watched while the calling page is mounted. */
export function useWorkspaceChanges(cwd: string | undefined): Changes {
  const host = useActive((a) => a.session)
  useEffect(() => {
    if (!cwd || !host) return
    return watch(cwd)
  }, [cwd, host])
  return useChanges((s) => (cwd ? s[cwd] : undefined)) ?? EMPTY
}
