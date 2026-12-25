import { getLocales } from 'expo-localization'
import { useSyncExternalStore } from 'react'
import { isZh, isZhLocale, type Lang, onLang, setZh } from '@aries/core/i18n'

export { isZh, type Lang, plural, t, tf, tn } from '@aries/core/i18n'

export const systemIsZh = (): boolean => isZhLocale(getLocales()[0]?.languageTag)

export function setLang(choice: Lang): void {
  setZh(choice === 'zh' || (choice === 'auto' && systemIsZh()))
}

export function useZh(): boolean {
  return useSyncExternalStore(onLang, isZh)
}
