// A short notice over the app ("Copied", "Could not stop: …"), one at a
// time, gone after a few seconds.

import { create } from 'zustand'
import { tn } from './i18n'

export interface Notice {
  id: number
  message: string
  tone: 'info' | 'error'
}

export const useNotice = create<{ notice: Notice | null }>(() => ({ notice: null }))

let next = 0
let timer: ReturnType<typeof setTimeout> | undefined

/** Says `message` (English; translated here) for a few seconds. */
export function notify(message: string, tone: Notice['tone'] = 'info'): void {
  clearTimeout(timer)
  useNotice.setState({ notice: { id: ++next, message: tn(message), tone } })
  timer = setTimeout(() => useNotice.setState({ notice: null }), tone === 'error' ? 5000 : 2500)
}
