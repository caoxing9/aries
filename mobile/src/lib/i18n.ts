// The phone's language: the person's choice in Settings, else the
// system's. The strings and their Chinese are `@sophon/core/i18n`, the Mac
// app's too.

import { getLocales } from 'expo-localization'
import { useSyncExternalStore } from 'react'
import { isZh, isZhLocale, type Lang, onLang, setZh } from '@sophon/core/i18n'

export { isZh, type Lang, plural, t, tf, tn } from '@sophon/core/i18n'

export const systemIsZh = (): boolean => isZhLocale(getLocales()[0]?.languageTag)

export function setLang(choice: Lang): void {
  setZh(choice === 'zh' || (choice === 'auto' && systemIsZh()))
}

/** Whether the UI is in Chinese now, for a component to re-render when it changes. */
export function useZh(): boolean {
  return useSyncExternalStore(onLang, isZh)
}
