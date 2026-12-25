import { create } from 'zustand'
import { isMainWindow, windowId } from '@/lib/window'
import { openAgentId, useApp } from '@/store/app'
import { share } from '@/store/share'

const AWAY_MS = 5 * 60_000
const TOLD_MS = 15_000

interface Looking {
  agentId: string
  usedAt: number
}

const useLooking = create<{ windows: Record<string, Looking> }>(() => ({ windows: {} }))

let usedAt = Date.now()

const here = (): boolean => document.hasFocus() && Date.now() - usedAt < AWAY_MS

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
