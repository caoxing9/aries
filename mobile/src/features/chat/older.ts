import { useCallback, useEffect, useRef } from 'react'
import { session, useApp } from '@/lib/app'

export function useOlder(agentId: string, rows: number): () => void {
  const items = useApp((s) => s.timelines[agentId]?.items)
  const hasOlder = useApp((s) => !!s.timelines[agentId]?.hasOlder)
  const from = useRef<number | null>(null)
  useEffect(() => {
    from.current = null
  }, [agentId])
  useEffect(() => {
    if (from.current === null) return
    if (!hasOlder || rows > from.current) from.current = null
    else void session()?.loadOlder(agentId)
  }, [items, rows, hasOlder, agentId])
  return useCallback(() => {
    from.current = rows
    void session()?.loadOlder(agentId)
  }, [agentId, rows])
}
