type Json = Record<string, unknown>

export type Install = {
  running: boolean
  line?: string
  startedAt?: number
  error?: string
  log?: string[]
}

export type Installs = Record<string, Install>

const names = (payload: Json): string[] =>
  Array.isArray(payload.providers) ? payload.providers.filter((p): p is string => typeof p === 'string') : []

const running = (payload: Json, now: number, was?: Install): Install => ({
  running: true,
  line: typeof payload.line === 'string' && payload.line ? payload.line : was?.running ? was.line : undefined,
  startedAt: typeof payload.elapsedMs === 'number' ? now - payload.elapsedMs : (was?.running && was.startedAt) || now,
})

export function installTold(installs: Installs, payload: Json, now: number): Installs {
  const next = { ...installs }
  for (const id of names(payload)) {
    if (payload.running === true) next[id] = running(payload, now, installs[id])
    else if (typeof payload.error === 'string')
      next[id] = {
        running: false,
        error: payload.error,
        log: Array.isArray(payload.log) ? payload.log.filter((l): l is string => typeof l === 'string') : undefined,
      }
    else delete next[id]
  }
  return next
}

export function installsListed(installs: Installs, payload: Json, now: number): Installs {
  const next: Installs = {}
  for (const [id, install] of Object.entries(installs)) if (!install.running) next[id] = install
  const list = Array.isArray(payload.installs) ? (payload.installs as Json[]) : []
  for (const one of list) for (const id of names(one)) next[id] = running(one, now, installs[id])
  return next
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
