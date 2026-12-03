// The UI's languages: English (the source strings) and Simplified Chinese.
// `t("Settings")` gives the string in the active language, the English
// string being the key, so one not translated shows in English. Each app
// picks the language (`setZh`) from the user's choice or the system's.
//
// The Chinese strings are `i18n/zh/*.json`, one file per area of the apps;
// the Mac app and the phone app share them.

import app from './i18n/zh/app.json'
import composer from './i18n/zh/composer.json'
import explorer from './i18n/zh/explorer.json'
import frame from './i18n/zh/frame.json'
import base from './i18n/zh/common.json'
import pagesAutomations from './i18n/zh/pages-automations.json'
import pagesDialogs from './i18n/zh/pages-dialogs.json'
import pagesPlugins from './i18n/zh/pages-plugins.json'
import pages from './i18n/zh/pages.json'
import timeline from './i18n/zh/timeline.json'
import orchestration from './i18n/zh/orchestration.json'
import phone from './i18n/zh/phone.json'
import phoneFiles from './i18n/zh/phone-files.json'
import phoneProjects from './i18n/zh/phone-projects.json'
import phoneSettings from './i18n/zh/phone-settings.json'

const ZH: Record<string, string> = Object.assign(
  {},
  base,
  app,
  composer,
  explorer,
  frame,
  pages,
  pagesAutomations,
  pagesDialogs,
  pagesPlugins,
  timeline,
  orchestration,
  phone,
  phoneFiles,
  phoneProjects,
  phoneSettings,
) as Record<string, string>

export type Lang = 'auto' | 'en' | 'zh'

let zh = false
const listeners = new Set<() => void>()

/** Whether a locale (`zh-Hans-CN`, `en-US`) is Chinese. */
export const isZhLocale = (locale: string | undefined): boolean => (locale ?? '').toLowerCase().startsWith('zh')

/** Sets the language; everything that listens (`onLang`) is told. */
export function setZh(next: boolean): void {
  if (next === zh) return
  zh = next
  listeners.forEach((listener) => listener())
}

export const isZh = (): boolean => zh

/** Called when the language changes; returns the way to stop. */
export function onLang(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The Chinese table, whole (the Mac app's main process, tests). */
export const zhTable = (): Readonly<Record<string, string>> => ZH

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
 * A notice in the active language: its own entry, else the template with
 * the most words of its own that it fills (`Could not load schedules: {}`
 * over `Could not {}: {}`), the words put in it translated too when they
 * have an entry.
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
    best = {
      literal,
      out: cn.replace(/\{\}/g, () => {
        const arg = args[i++] ?? ''
        return ZH[arg] ?? arg
      }),
    }
  }
  return best?.out ?? en
}

/** The strings with no Chinese yet (a check for tests). */
export function untranslated(strings: string[]): string[] {
  return strings.filter((s) => !(s in ZH))
}
