// A short notice over the app ("Copied", "Could not stop: …"), one at a
// time, gone after a few seconds.

import { create } from 'zustand'
import { tn } from './i18n'

export interface Notice {
  id: number
  message: string
  tone: 'info' | 'error'
  /** A button on it ("Undo"): its label (English) and what it does. */
  action?: { label: string; run: () => void }
}

export const useNotice = create<{ notice: Notice | null }>(() => ({ notice: null }))

let next = 0
let timer: ReturnType<typeof setTimeout> | undefined

/** Says `message` (English; translated here) for a few seconds; with `action`, a button on it, and longer. */
export function notify(message: string, tone: Notice['tone'] = 'info', action?: Notice['action']): void {
  clearTimeout(timer)
  useNotice.setState({
    notice: { id: ++next, message: tn(message), tone, action: action && { label: tn(action.label), run: action.run } },
  })
  timer = setTimeout(dismiss, action ? 6000 : tone === 'error' ? 5000 : 2500)
}

export function dismiss(): void {
  clearTimeout(timer)
  useNotice.setState({ notice: null })
}
