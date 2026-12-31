import { useEffect, useState } from 'react'
import { useAppOf } from './app'
import { SHOW_AFTER_MS } from './link'

export function useConnected(hostId?: string): boolean {
  const open = useAppOf(hostId, (s) => s.conn.status === 'open')
  const [settled, setSettled] = useState(open)
  useEffect(() => {
    if (open) {
      setSettled(true)
      return
    }
    const timer = setTimeout(() => setSettled(false), SHOW_AFTER_MS)
    return () => clearTimeout(timer)
  }, [open])
  return open || settled
}
