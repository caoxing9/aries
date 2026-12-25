import type { Agent } from '@aries/core/model'
import { isMainWindow } from '@/lib/window'
import { client, notify, onConnected, useApp } from '@/store/app'

export const QUIET_MS = 30_000

export function newerVersion(a: string, b: string): boolean {
  const numbers = (v: string) =>
    v
      .trim()
      .replace(/^v/, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const x = numbers(a)
  const y = numbers(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return false
}

export function upgradeDue(
  running: string,
  carried: string | null,
  agents: Agent[],
  now: number,
  quietMs = QUIET_MS,
): boolean {
  if (!carried || !running.trim() || !newerVersion(carried, running)) return false
  if (agents.some((a) => a.status === 'running' || a.status === 'initializing')) return false
  const since = now - quietMs
  return !agents.some((a) => [a.updatedAt, a.lastUserMessageAt].some((t) => Date.parse(t) >= since))
}

let done = false
let timer: ReturnType<typeof setTimeout> | null = null

function look(): void {
  if (done || timer) return
  timer = setTimeout(async () => {
    timer = null
    const conn = useApp.getState().conn
    if (conn.status !== 'open') return
    const carried = await window.aries.carriedServiceVersion?.()
    if (!upgradeDue(conn.version, carried ?? null, Object.values(useApp.getState().agents), Date.now())) {
      if (carried && newerVersion(carried, conn.version)) look()
      return
    }
    done = true
    notify(`Updating the service to ${carried}…`)
    const stopped = await window.aries.stopServiceForUpgrade()
    if (!stopped.ok) {
      notify(`The service was not updated: ${stopped.error}`, 'error')
      return
    }
    client.reconnect()
  }, QUIET_MS)
}

if (isMainWindow) onConnected(look)
