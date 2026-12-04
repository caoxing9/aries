// Whether someone is looking at a conversation, in whichever of the app's
// windows: what finishes or asks there is not told to them by a notification
// (the main window's to send). Each conversation's own window says which one
// it shows while it is in front.

import { create } from 'zustand'
import { isMainWindow, windowId } from '@/lib/window'
import { openAgentId, useApp } from '@/store/app'
import { share } from '@/store/share'

/** Someone is here: the window in front, and used in the last five minutes (as the phone's pushes count it). */
const AWAY_MS = 5 * 60_000
/** How often a window in use says so to the main one. */
const TOLD_MS = 15_000

interface Looking {
  agentId: string
  usedAt: number
}

/** The conversation each of the other windows shows, by window, while it is in front. */
const useLooking = create<{ windows: Record<string, Looking> }>(() => ({ windows: {} }))

let usedAt = Date.now()

const here = (): boolean => document.hasFocus() && Date.now() - usedAt < AWAY_MS

/** Whether conversation `agentId` is in front of someone now. */
export const seenNow = (agentId: string): boolean =>
  (here() && openAgentId() === agentId) ||
  Object.values(useLooking.getState().windows).some((w) => w.agentId === agentId && Date.now() - w.usedAt < AWAY_MS)

function forget(id: string): void {
  const { [id]: told, ...windows } = useLooking.getState().windows
  if (told) useLooking.setState({ windows })
}

function tell(): void {
  const agentId = document.hasFocus() ? openAgentId() : undefined
  if (!agentId) return forget(windowId)
  const { windows } = useLooking.getState()
  const told = windows[windowId]
  if (told?.agentId !== agentId || usedAt - told.usedAt > TOLD_MS)
    useLooking.setState({ windows: { ...windows, [windowId]: { agentId, usedAt } } })
}

export function watchPresence(): void {
  share('looking', useLooking)
  for (const event of ['keydown', 'pointerdown', 'pointermove', 'wheel'] as const) {
    window.addEventListener(
      event,
      () => {
        usedAt = Date.now()
        if (!isMainWindow) tell()
      },
      { capture: true, passive: true },
    )
  }
  if (isMainWindow) {
    window.aries.onWindowClosed((id) => forget(id))
    return
  }
  window.addEventListener('focus', () => {
    usedAt = Date.now()
    tell()
  })
  window.addEventListener('blur', tell)
  useApp.subscribe((s, before) => s.view !== before.view && tell())
}
