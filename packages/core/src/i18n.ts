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

export const isZhLocale = (locale: string | undefined): boolean => (locale ?? '').toLowerCase().startsWith('zh')

export function setZh(next: boolean): void {
  if (next === zh) return
  zh = next
  listeners.forEach((listener) => listener())
}

export const isZh = (): boolean => zh

export function onLang(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const zhTable = (): Readonly<Record<string, string>> => ZH

export function t(en: string): string {
  return zh ? (ZH[en] ?? en) : en
}

export function tf(en: string, ...args: (string | number)[]): string {
  let i = 0
  return t(en).replace(/\{\}/g, () => String(args[i++] ?? ''))
}

export function plural(n: number, one: string, many: string): string {
  return tf(n === 1 ? one : many, n)
}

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

export function untranslated(strings: string[]): string[] {
  return strings.filter((s) => !(s in ZH))
}
