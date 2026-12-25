type IdleCallback = (cb: () => void, options?: { timeout?: number }) => number
type CancelIdle = (id: number) => void

export function scheduleIdle(fn: () => void, timeoutMs = 1500): () => void {
  const g = globalThis as { requestIdleCallback?: IdleCallback; cancelIdleCallback?: CancelIdle }
  if (typeof g.requestIdleCallback === 'function') {
    const id = g.requestIdleCallback(fn, { timeout: timeoutMs })
    return () => {
      g.cancelIdleCallback?.(id)
    }
  }
  const timer = setTimeout(fn, 50)
  return () => clearTimeout(timer)
}
