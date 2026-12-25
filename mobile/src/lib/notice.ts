import { create } from 'zustand'
import { tn } from './i18n'

export interface Notice {
  id: number
  message: string
  tone: 'info' | 'error'
  action?: { label: string; run: () => void }
}

export const useNotice = create<{ notice: Notice | null }>(() => ({ notice: null }))

let next = 0
let timer: ReturnType<typeof setTimeout> | undefined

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
