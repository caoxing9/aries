// The pictures of messages sent from elsewhere (the Mac, another phone):
// asked of the computer, which keeps them, once per message while the app runs.

import { useEffect } from 'react'
import { create } from 'zustand'
import { session } from '@/lib/app'
import { usePictures } from '@/lib/pictures'

const useFetched = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))
const asking = new Set<string>()

/** A message's pictures: kept on this phone when it sent them, else the computer's (`[]` until they come). */
export function useMessagePictures(agentId: string, messageId: string | undefined, named: number): string[] {
  const kept = usePictures((s) => (messageId ? s.byMessage[messageId] : undefined))
  const fetched = useFetched((s) => (messageId ? s.byMessage[messageId] : undefined))
  useEffect(() => {
    if (kept || fetched || !messageId || named === 0 || asking.has(messageId)) return
    const s = session()
    if (!s) return
    asking.add(messageId)
    void s
      .messagePictures(agentId, messageId)
      .then((list) => useFetched.setState((st) => ({ byMessage: { ...st.byMessage, [messageId]: list } })))
      .finally(() => asking.delete(messageId))
  }, [kept, fetched, agentId, messageId, named])
  return kept ?? fetched ?? NONE
}

const NONE: string[] = []
