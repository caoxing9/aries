// Where Aries keeps its own files: `~/.aries` (`ARIES_DATA_DIR` points
// it elsewhere): the bridge's
// keys and devices (`bridge.json`), who wants push notifications
// (`push.json`), the saved hosts (`hosts.json`), the settings
// (`settings.json`). The same files earlier versions kept, so phones paired
// with them stay paired, and their hosts stay saved.

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export function dataDir(): string {
  if (process.env.ARIES_DATA_DIR) return process.env.ARIES_DATA_DIR
  // A service home of its own (a dev run's `~/.aries-dev/service`): the
  // folder beside it, not the installed app's keys and paired phones.
  const service = process.env.ARIES_SERVICE_HOME
  if (service && basename(service) === 'service') return dirname(service)
  return join(homedir(), '.aries')
}

export function dataPath(name: string): string {
  return join(dataDir(), name)
}

/** The first space's service home: `ARIES_SERVICE_HOME`, else `~/.aries/service`. */
export function firstSpaceHome(): string {
  return process.env.ARIES_SERVICE_HOME || join(homedir(), '.aries', 'service')
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Writes `value` at `path` for this user alone (0600: the files hold keys,
 * tokens and passwords), through a file beside it so a reader never sees
 * half of it.
 */
export function writePrivate(path: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

export function removeFile(path: string): boolean {
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

export const sameJson = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a, b)

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** A fresh id as Rust's `Uuid::new_v4().simple()`: 32 hex digits. */
export const simpleUuid = (): string => crypto.randomUUID().replaceAll('-', '')

// ---------------------------------------------------------------------------
// `settings.json`: what Aries reads there, and nothing else is kept

/** The look's keys (`src/main/settings.ts`, the page's `features/pages/look.ts`). */
export const SETTINGS_KEYS = [
  'appearance',
  'colorTheme',
  'accentColor',
  'backgroundColor',
  'bubbleColor',
  'fontFamily',
  'monoFontFamily',
  'fontSize',
  'contentWidth',
  'contentWidthPercent',
  'compact',
  'tableLines',
] as const

/** Every key Aries reads in the file: the look's, and the first space's name (`hosts.ts`). */
const FILE_KEYS: readonly string[] = [...SETTINGS_KEYS, 'mySpaceName']

/** The file's keys Aries reads, as they are; the rest (the earlier Mac app's) left out. */
export function knownSettings(): Record<string, unknown> {
  const v = readJson(dataPath('settings.json'))
  if (!v || typeof v !== 'object') return {}
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => FILE_KEYS.includes(k)))
}
