// The UI's languages: English (the source strings) and Simplified Chinese,
// as in the NSH app (`src/i18n.rs`): `t("Settings")` gives the string in the
// active language, the English string being the key, so one not translated
// shows in English. The language is the user's choice in Settings, else the
// system's; `SOPHON_LANG=en|zh` wins over both (tests, screenshots).
//
// The Chinese strings are `zh/*.json`: `nsh.json` is the NSH app's table,
// taken as it is so both apps say the same things; the others add what only
// this app shows, one file per area of the app.

import { useSyncExternalStore } from 'react'

export type Lang = 'auto' | 'en' | 'zh'

const files = import.meta.glob<Record<string, string>>('./zh/*.json', { eager: true, import: 'default' })
const ZH: Record<string, string> = Object.assign({}, ...Object.values(files))

let zh = false
let started = false
const listeners = new Set<() => void>()

/** Whether the system's first language is Chinese (Electron follows macOS's list, or `SOPHON_LANG`). */
export function systemIsZh(): boolean {
  if (typeof navigator === 'undefined') return false
  const first = navigator.languages?.[0] ?? navigator.language ?? ''
  return first.toLowerCase().startsWith('zh')
}

/** Sets the language from the user's choice; the UI re-renders in it. */
export function setLang(choice: Lang): void {
  const next = choice === 'zh' || (choice === 'auto' && systemIsZh())
  if (next === zh && started) return
  started = true
  zh = next
  if (typeof document !== 'undefined') document.documentElement.lang = zh ? 'zh-CN' : 'en'
  // The menu bar follows.
  if (typeof window !== 'undefined') window.sophon?.setLanguage?.(zh)
  listeners.forEach((listener) => listener())
}

export const isZh = (): boolean => zh

/** Whether the UI is in Chinese now, for a component to re-render when it changes. */
export function useZh(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => zh,
  )
}

/** `en` in the active language. */
export function t(en: string): string {
  return zh ? (ZH[en] ?? en) : en
}

/** `en`, a template with `{}` placeholders, in the active language, with `args` in its placeholders in order. */
export function tf(en: string, ...args: (string | number)[]): string {
  let i = 0
  return t(en).replace(/\{\}/g, () => String(args[i++] ?? ''))
}

/** "1 file" or "3 files", in the active language (Chinese has no plural: the `one` form's words with the number). */
export function plural(n: number, one: string, many: string): string {
  return tf(n === 1 ? one : many, n)
}

/**
 * A notice in the active language (the NSH app's `tr_notice`): its own
 * entry, else the template with the most words of its own that it fills
 * (`Could not load schedules: {}` over `Could not {}: {}`), the words put
 * in it translated too when they have an entry.
 */
export function tn(en: string): string {
  if (!zh) return en
  if (en in ZH) return ZH[en]
  let best: { literal: number; out: string } | null = null
  for (const [template, cn] of Object.entries(ZH)) {
    if (!template.includes('{}')) continue
    const parts = template.split('{}')
    const pattern = new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]*?)')}$`)
    const m = pattern.exec(en)
    if (!m) continue
    const literal = template.length - 2 * (parts.length - 1)
    if (best && best.literal >= literal) continue
    const args = m.slice(1)
    let i = 0
    best = { literal, out: cn.replace(/\{\}/g, () => {
      const arg = args[i++] ?? ''
      return ZH[arg] ?? arg
    }) }
  }
  return best?.out ?? en
}

/** The strings with no Chinese yet (a check for tests). */
export function untranslated(strings: string[]): string[] {
  return strings.filter((s) => !(s in ZH))
}
