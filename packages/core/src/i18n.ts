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

interface CompiledTemplate {
  parts: string[]
  literal: number
  prefix: string
  suffix: string
  longestLiteral: string
  cn: string
}

const TN_MAX_LENGTH = 512
const TN_CACHE_MAX = 256
const tnCache = new Map<string, string>()
let compiledTemplates: CompiledTemplate[] | null = null

function getCompiledTemplates(): CompiledTemplate[] {
  if (compiledTemplates) return compiledTemplates
  const list: CompiledTemplate[] = []
  for (const [template, cn] of Object.entries(ZH)) {
    if (!template.includes('{}')) continue
    const parts = template.split('{}')
    const literal = template.length - 2 * (parts.length - 1)
    let longestLiteral = ''
    for (let i = 1; i < parts.length - 1; i++) {
      if (parts[i].length > longestLiteral.length) longestLiteral = parts[i]
    }
    list.push({
      parts,
      literal,
      prefix: parts[0],
      suffix: parts[parts.length - 1],
      longestLiteral,
      cn,
    })
  }
  list.sort((a, b) => b.literal - a.literal)
  compiledTemplates = list
  return list
}

function matchTemplate(en: string, tpl: CompiledTemplate): string[] | null {
  if (en.length < tpl.literal) return null
  if (tpl.prefix && !en.startsWith(tpl.prefix)) return null
  if (tpl.suffix && !en.endsWith(tpl.suffix)) return null
  const endLimit = en.length - tpl.suffix.length
  if (tpl.parts.length === 2) {
    return [en.slice(tpl.prefix.length, endLimit)]
  }
  if (tpl.longestLiteral && !en.includes(tpl.longestLiteral)) return null
  const args: string[] = []
  let pos = tpl.prefix.length
  const lastMiddle = tpl.parts.length - 2
  for (let i = 1; i <= lastMiddle; i++) {
    const lit = tpl.parts[i]
    const at = en.indexOf(lit, pos)
    if (at < 0 || at + lit.length > endLimit) return null
    args.push(en.slice(pos, at))
    pos = at + lit.length
  }
  args.push(en.slice(pos, endLimit))
  return args
}

export function tn(en: string): string {
  if (!zh) return en
  if (en in ZH) return ZH[en]
  if (en.length > TN_MAX_LENGTH) return en
  const cached = tnCache.get(en)
  if (cached !== undefined) return cached
  let out = en
  const templates = getCompiledTemplates()
  for (let tIdx = 0; tIdx < templates.length; tIdx++) {
    const tpl = templates[tIdx]
    const args = matchTemplate(en, tpl)
    if (!args) continue
    let i = 0
    out = tpl.cn.replace(/\{\}/g, () => {
      const arg = args[i++] ?? ''
      return ZH[arg] ?? arg
    })
    break
  }
  if (tnCache.size >= TN_CACHE_MAX) {
    const oldest = tnCache.keys().next().value
    if (oldest !== undefined) tnCache.delete(oldest)
  }
  tnCache.set(en, out)
  return out
}

export function untranslated(strings: string[]): string[] {
  return strings.filter((s) => !(s in ZH))
}
