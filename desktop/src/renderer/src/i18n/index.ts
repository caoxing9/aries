// The UI's languages (`@sophon/core/i18n`), as the Mac app picks one: the
// user's choice in Settings, else the system's; `SOPHON_LANG=en|zh` wins
// over both (tests, screenshots).

import { useSyncExternalStore } from 'react'
import { isZh, isZhLocale, type Lang, onLang, setZh } from '@sophon/core/i18n'

export { isZh, type Lang, plural, t, tf, tn, untranslated } from '@sophon/core/i18n'

let started = false

/** Whether the system's first language is Chinese (Electron follows macOS's list, or `SOPHON_LANG`). */
export function systemIsZh(): boolean {
  if (typeof navigator === 'undefined') return false
  return isZhLocale(navigator.languages?.[0] ?? navigator.language)
}

/** Sets the language from the user's choice; the UI re-renders in it. */
export function setLang(choice: Lang): void {
  const next = choice === 'zh' || (choice === 'auto' && systemIsZh())
  if (next === isZh() && started) return
  started = true
  setZh(next)
  if (typeof document !== 'undefined') document.documentElement.lang = next ? 'zh-CN' : 'en'
  // The menu bar follows.
  if (typeof window !== 'undefined') window.sophon?.setLanguage?.(next)
}

/** Whether the UI is in Chinese now, for a component to re-render when it changes. */
export function useZh(): boolean {
  return useSyncExternalStore(onLang, isZh)
}
