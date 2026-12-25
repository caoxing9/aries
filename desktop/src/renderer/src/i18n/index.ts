import { useSyncExternalStore } from 'react'
import { isZh, isZhLocale, type Lang, onLang, setZh } from '@aries/core/i18n'

export { isZh, type Lang, plural, t, tf, tn, untranslated } from '@aries/core/i18n'

let started = false

export function systemIsZh(): boolean {
  if (typeof navigator === 'undefined') return false
  return isZhLocale(navigator.languages?.[0] ?? navigator.language)
}

export function setLang(choice: Lang): void {
  const next = choice === 'zh' || (choice === 'auto' && systemIsZh())
  if (next === isZh() && started) return
  started = true
  setZh(next)
  if (typeof document !== 'undefined') document.documentElement.lang = next ? 'zh-CN' : 'en'
  if (typeof window !== 'undefined') window.aries?.setLanguage?.(next)
}

export function useZh(): boolean {
  return useSyncExternalStore(onLang, isZh)
}
