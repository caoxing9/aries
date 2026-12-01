// The notice over the main surface, as the NSH app has it (`store::notify`,
// `ui/shared/notice.rs`): one at a time, gone after 8 seconds, with an
// action (Undo, after archiving) when it has one.

import { create } from 'zustand'

export interface NoticeAction {
  label: string
  run: () => void
}

export interface Notice {
  id: number
  message: string
  tone: 'info' | 'error'
  action?: NoticeAction
}

export const useNotice = create<{ notice: Notice | null }>(() => ({ notice: null }))

let next = 1
const LASTS = 8000

export function showNotice(message: string, tone: Notice['tone'] = 'info', action?: NoticeAction): void {
  const id = next++
  useNotice.setState({ notice: { id, message, tone, action } })
  setTimeout(() => dismissNotice(id), LASTS)
}

/** Puts the notice away (`id`: only if it is still the one shown). */
export function dismissNotice(id?: number): void {
  const shown = useNotice.getState().notice
  if (shown && (id === undefined || shown.id === id)) useNotice.setState({ notice: null })
}

export function runNoticeAction(): void {
  const action = useNotice.getState().notice?.action
  dismissNotice()
  action?.run()
}
