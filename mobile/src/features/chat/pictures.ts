import { useEffect } from 'react'
import { create } from 'zustand'
import { session } from '@/lib/app'
import { usePictures } from '@/lib/pictures'
import { onSessionBind } from './store'

export const MAX_FETCHED_PICTURES = 40

const useFetched = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))
const fetchedOrder = new Set<string>()
const asking = new Set<string>()
let generation = 0

function touchFetched(messageId: string): void {
  fetchedOrder.delete(messageId)
  fetchedOrder.add(messageId)
}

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

export function clearFetchedPictures(): void {
  generation += 1
  fetchedOrder.clear()
  asking.clear()
  useFetched.setState({ byMessage: {} })
}

export function getFetchedPictures(messageId: string): string[] | undefined {
  const hit = useFetched.getState().byMessage[messageId]
  if (hit !== undefined) touchFetched(messageId)
  return hit
}

onSessionBind(clearFetchedPictures)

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
