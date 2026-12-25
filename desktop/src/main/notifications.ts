import { app, ipcMain, Notification } from 'electron'
import type { SystemNotification } from '../shared/bridge'
import { sendToRenderer, showMainWindow } from './window'

const shown = new Map<string, Notification>()

export const recorded: SystemNotification[] = []

function show({ title, body, agentId, tag, silent }: SystemNotification): void {
  if (typeof title !== 'string') return
  if (process.env.ARIES_E2E) {
    recorded.push({ title, body, agentId, tag })
    return
  }
  if (!Notification.isSupported()) return
  const key = tag ?? agentId ?? `${Date.now()}`
  shown.get(key)?.close()
  const notification = new Notification({ title, body: body ?? '', silent: silent === true })
  notification.on('click', () => {
    openFromNotification(agentId)
    shown.delete(key)
  })
  notification.on('close', () => {
    if (shown.get(key) === notification) shown.delete(key)
  })
  shown.set(key, notification)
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
