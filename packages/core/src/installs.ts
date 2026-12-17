// An agent's CLI being installed on the service's host, as the service
// tells it (`provider.install.update`, `provider.installs.request`): by
// provider, for the Mac app's and the phone's Settings › Coding agents.

type Json = Record<string, unknown>

export type Install = {
  running: boolean
  /** What the installer last wrote. */
  line?: string
  /** When it began, by this device's clock. */
  startedAt?: number
  error?: string
  /** The last of what the installer wrote, when it failed. */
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

/** The installs after one `provider.install.update`: every provider of the family follows it. */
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

/** The installs after the service listed those under way: the others are not running (what one failed with stays). */
export function installsListed(installs: Installs, payload: Json, now: number): Installs {
  const next: Installs = {}
  for (const [id, install] of Object.entries(installs)) if (!install.running) next[id] = install
  const list = Array.isArray(payload.installs) ? (payload.installs as Json[]) : []
  for (const one of list) for (const id of names(one)) next[id] = running(one, now, installs[id])
  return next
}

/** `0:07`, `12:40`: how long an install has run. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
