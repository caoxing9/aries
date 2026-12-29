export interface TickerSource {
  isActive(): boolean
  subscribeActive(onChange: (active: boolean) => void): () => void
}

export interface Ticker {
  subscribe(cb: () => void): () => void
}

export function createTicker(source: TickerSource, intervalMs = 1000): Ticker {
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | null = null
  let detachSource: (() => void) | null = null
  let active = false

  function fire(): void {
    for (const fn of [...listeners]) {
      if (!listeners.has(fn)) continue
      try {
        fn()
      } catch {}
    }
  }

  function start(): void {
    if (timer !== null || !active || listeners.size === 0) return
    timer = setInterval(fire, intervalMs)
  }

  function stop(): void {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  function attach(): void {
    if (detachSource !== null) return
    active = source.isActive()
    let detached = false
    const off = source.subscribeActive((nextActive) => {
      if (detached || nextActive === active) return
      active = nextActive
      if (!active) {
        stop()
        return
      }
      if (listeners.size > 0) {
        fire()
        start()
      }
    })
    if (listeners.size === 0) {
      detached = true
      off()
      return
    }
    detachSource = () => {
      detached = true
      off()
    }
  }

  function detach(): void {
    if (detachSource === null) return
    const off = detachSource
    detachSource = null
    off()
  }

  return {
    subscribe(cb: () => void): () => void {
      listeners.add(cb)
      attach()
      start()
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        listeners.delete(cb)
        if (listeners.size === 0) {
          stop()
          detach()
        }
      }
    },
  }
}
