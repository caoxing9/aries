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

export function dismissNotice(id?: number): void {
  const shown = useNotice.getState().notice
  if (shown && (id === undefined || shown.id === id)) useNotice.setState({ notice: null })
}

export function runNoticeAction(): void {
  const action = useNotice.getState().notice?.action
  dismissNotice()
  action?.run()
}
