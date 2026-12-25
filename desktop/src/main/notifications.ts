import { app, ipcMain, Notification } from 'electron'
import type { SystemNotification } from '../shared/bridge'
import { sendToRenderer, showMainWindow } from './window'

const MAX_SHOWN = 64
const SHOWN_TTL_MS = 10 * 60_000

const shown = new Map<string, { notification: Notification; at: number }>()
let sweepTimer: ReturnType<typeof setTimeout> | null = null

export const recorded: SystemNotification[] = []

function sweepShown(): void {
  if (sweepTimer) {
    clearTimeout(sweepTimer)
    sweepTimer = null
  }
  const now = Date.now()
  let oldestAt = Infinity
  for (const [key, entry] of shown) {
    if (now - entry.at >= SHOWN_TTL_MS) shown.delete(key)
    else if (entry.at < oldestAt) oldestAt = entry.at
  }
  if (shown.size > 0 && oldestAt < Infinity) {
    const delay = Math.max(1000, SHOWN_TTL_MS - (now - oldestAt))
    sweepTimer = setTimeout(sweepShown, delay)
    sweepTimer.unref?.()
  }
}

function show({ title, body, agentId, tag, silent }: SystemNotification): void {
  if (typeof title !== 'string') return
  if (process.env.ARIES_E2E) {
    recorded.push({ title, body, agentId, tag })
    return
  }
  if (!Notification.isSupported()) return
  const key = tag ?? agentId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const existing = shown.get(key)
  if (existing) {
    existing.notification.close()
    shown.delete(key)
  }
  const notification = new Notification({ title, body: body ?? '', silent: silent === true })
  notification.on('click', () => {
    openFromNotification(agentId)
    if (shown.get(key)?.notification === notification) shown.delete(key)
  })
  notification.on('close', () => {
    if (shown.get(key)?.notification === notification) shown.delete(key)
  })
  shown.set(key, { notification, at: Date.now() })
  while (shown.size > MAX_SHOWN) {
    const oldest = shown.keys().next().value
    if (oldest === undefined) break
    shown.delete(oldest)
  }
  sweepShown()
  notification.show()
}

export function openFromNotification(agentId?: string): void {
  showMainWindow()
  if (agentId) sendToRenderer('notify:click', agentId)
}

export function setUpNotifications(): void {
  if (process.env.ARIES_E2E) Object.assign(globalThis, { ariesE2E: { notifications: recorded, openFromNotification } })
  ipcMain.handle('notify:show', (_event, notification: SystemNotification) => show(notification))
  ipcMain.on('app:badge', (_event, count: unknown) => {
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
    app.setBadgeCount(n)
  })
}
