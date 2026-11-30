// The menu bar's and the main process's words in the page's language: the
// same tables (`renderer/src/i18n/zh/*.json`), the language the page tells
// (`app:language`) once it has resolved the user's choice.

import { ipcMain } from 'electron'

const files = import.meta.glob<Record<string, string>>('../renderer/src/i18n/zh/*.json', { eager: true, import: 'default' })
const ZH: Record<string, string> = Object.assign({}, ...Object.values(files))

let zh = false
const listeners = new Set<() => void>()

export const t = (en: string): string => (zh ? (ZH[en] ?? en) : en)

export function tf(en: string, ...args: (string | number)[]): string {
  let i = 0
  return t(en).replace(/\{\}/g, () => String(args[i++] ?? ''))
}

/** Called again when the language changes (the menu is built anew). */
export function onLanguage(listener: () => void): void {
  listeners.add(listener)
}

export function registerLanguage(): void {
  ipcMain.on('app:language', (_event, value: unknown) => {
    const next = value === true
    if (next === zh) return
    zh = next
    listeners.forEach((listener) => listener())
  })
}
