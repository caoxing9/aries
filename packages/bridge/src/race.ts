import type { Upstream } from './host'

export type Attempt = () => Promise<Upstream | null>

export function firstUpstream(attempts: readonly Attempt[], headStartMs: number): Promise<Upstream | null> {
  return new Promise((resolve) => {
    let next = 0
    let running = 0
    let settled = false
    let headStart: ReturnType<typeof setTimeout> | undefined

    const settle = (upstream: Upstream | null) => {
      settled = true
      clearTimeout(headStart)
      resolve(upstream)
    }

    const ended = (upstream: Upstream | null) => {
      running -= 1
      if (settled) upstream?.close()
      else if (upstream) settle(upstream)
      else if (next < attempts.length) startNext()
      else if (running === 0) settle(null)
    }

    const startNext = () => {
      clearTimeout(headStart)
      const attempt = attempts[next]
      if (!attempt) {
        if (running === 0) settle(null)
        return
      }
      next += 1
      running += 1
      if (next < attempts.length) headStart = setTimeout(startNext, headStartMs)
      void attempt().then(ended, () => ended(null))
    }

    startNext()
  })
}
