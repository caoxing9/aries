// The pictures of messages sent from elsewhere (the Mac, another phone):
// asked of the computer, which keeps them, once per message while the app runs.

import { useEffect } from 'react'
import { create } from 'zustand'
import { session } from '@/lib/app'
import { usePictures } from '@/lib/pictures'
import { onSessionBind } from './store'

/** Maximum remote messages whose fetched base64 picture arrays stay cached in memory. */
export const MAX_FETCHED_PICTURES = 40

const useFetched = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))
const fetchedOrder = new Set<string>()
const asking = new Set<string>()
let generation = 0

function touchFetched(messageId: string): void {
  fetchedOrder.delete(messageId)
  fetchedOrder.add(messageId)
}

/** Stores fetched pictures for `messageId`, evicting least-recently-used entries past `MAX_FETCHED_PICTURES`. */
export function recordFetchedPictures(messageId: string, list: string[]): void {
  touchFetched(messageId)
  useFetched.setState((st) => {
    const byMessage = { ...st.byMessage, [messageId]: list }
    while (fetchedOrder.size > MAX_FETCHED_PICTURES) {
      const oldest = fetchedOrder.values().next().value
      if (oldest === undefined) break
      fetchedOrder.delete(oldest)
      delete byMessage[oldest]
    }
    return { byMessage }
  })
}

/** Clears cached remote message pictures (called automatically when switching hosts via `bindSession`). */
export function clearFetchedPictures(): void {
  generation += 1
  fetchedOrder.clear()
  asking.clear()
  useFetched.setState({ byMessage: {} })
}

/** Reads the cached remote pictures for `messageId`, if any (also touches LRU). */
export function getFetchedPictures(messageId: string): string[] | undefined {
  const hit = useFetched.getState().byMessage[messageId]
  if (hit !== undefined) touchFetched(messageId)
  return hit
}

onSessionBind(clearFetchedPictures)

/** A message's pictures: kept on this phone when it sent them, else the computer's (`[]` until they come). */
export function useMessagePictures(agentId: string, messageId: string | undefined, named: number): string[] {
  const kept = usePictures((s) => (messageId ? s.byMessage[messageId] : undefined))
  const fetched = useFetched((s) => (messageId ? s.byMessage[messageId] : undefined))
  useEffect(() => {
    if (fetched && messageId) {
      touchFetched(messageId)
      return
    }
    if (kept || fetched || !messageId || named === 0 || asking.has(messageId)) return
    const s = session()
    if (!s) return
    const gen = generation
    asking.add(messageId)
    void s
      .messagePictures(agentId, messageId)
      .then((list) => {
        if (gen === generation) recordFetchedPictures(messageId, list)
      })
      .finally(() => {
        if (gen === generation) asking.delete(messageId)
      })
  }, [kept, fetched, agentId, messageId, named])
  return kept ?? fetched ?? NONE
}

const NONE: string[] = []
