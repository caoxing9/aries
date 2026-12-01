// System notifications and the Dock's badge. The renderer decides when an
// agent is worth a notification (it knows the agents, the settings and
// which one is open); this shows it, and a click brings the window forward
// and opens the agent.

import { app, ipcMain, Notification } from 'electron'
import type { SystemNotification } from '../shared/bridge'
import { sendToRenderer, showMainWindow } from './window'

/**
 * Shown ones, by tag: a notification that is collected loses its click
 * handler, and one with the same tag takes the place of the last.
 */
const shown = new Map<string, Notification>()

/** Under the e2e harness: kept here for the test to read, not shown on the desktop. */
export const recorded: SystemNotification[] = []

function show({ title, body, agentId, tag, silent }: SystemNotification): void {
  if (typeof title !== 'string') return
  if (process.env.SOPHON_E2E) {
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

/** What a click on a notification does: the window forward, the agent open. */
export function openFromNotification(agentId?: string): void {
  showMainWindow()
  if (agentId) sendToRenderer('notify:click', agentId)
}

export function setUpNotifications(): void {
  if (process.env.SOPHON_E2E) Object.assign(globalThis, { sophonE2E: { notifications: recorded, openFromNotification } })
  ipcMain.handle('notify:show', (_event, notification: SystemNotification) => show(notification))
  ipcMain.on('app:badge', (_event, count: unknown) => {
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
    app.setBadgeCount(n)
  })
}
