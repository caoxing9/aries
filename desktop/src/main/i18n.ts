// The menu bar's and the main process's words in the page's language: the
// same tables (`@sophon/core/i18n`), the language the page tells
// (`app:language`) once it has resolved the user's choice.

import { ipcMain } from 'electron'

import { zhTable } from '@sophon/core/i18n'

const ZH = zhTable()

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
