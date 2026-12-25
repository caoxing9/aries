import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { app, ipcMain, powerSaveBlocker, systemPreferences } from 'electron'
import { FEEDBACK_URL, type Filed, fileIssue as sendIssue, type IssueReport } from '@aries/core/feedback'
import { dataDir } from './bridge/files'
import { redact } from './logtail'

const MAX_BYTES = 1024 * 1024
const MAX_PENDING_LINES = 2000
const FLUSH_DELAY_MS = 50

export const appLogPath = (): string => join(dataDir(), 'aries.log')

function stamp(): string {
  const d = new Date()
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

const pendingLines: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushing: Promise<void> | null = null
let preparedDir: string | null = null

async function drainLogAsync(): Promise<void> {
  while (pendingLines.length > 0) {
    const batch = pendingLines.splice(0).join('')
    const path = appLogPath()
    const dir = dirname(path)
    try {
      if (preparedDir !== dir) {
        await mkdir(dir, { recursive: true })
        preparedDir = dir
      }
      const info = await stat(path).catch(() => null)
      if (info && info.size > MAX_BYTES) await rename(path, `${path}.1`).catch(() => {})
      await appendFile(path, batch)
    } catch {}
  }
}

export function flushAppLog(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (flushing) return flushing
  if (pendingLines.length === 0) return Promise.resolve()
  flushing = drainLogAsync().finally(() => {
    flushing = null
    if (pendingLines.length > 0) scheduleLogFlush()
  })
  return flushing
}

function scheduleLogFlush(): void {
  if (flushTimer || flushing) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushAppLog()
  }, FLUSH_DELAY_MS)
  flushTimer.unref?.()
}

export function flushAppLogSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (pendingLines.length === 0) return
  const batch = pendingLines.splice(0).join('')
  const path = appLogPath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    try {
      if (statSync(path).size > MAX_BYTES) renameSync(path, `${path}.1`)
    } catch {}
    appendFileSync(path, batch)
  } catch {}
}

export function appLog(level: 'INFO' | 'WARN' | 'ERROR', target: string, message: string): void {
  const line = redact(`${stamp()} ${level.padEnd(5)} ${target}: ${message}`, [], homedir())
  if (pendingLines.length >= MAX_PENDING_LINES) pendingLines.shift()
  pendingLines.push(`${line}\n`)
  scheduleLogFlush()
}

function keepLog(): void {
  for (const [method, level] of [
    ['warn', 'WARN'],
    ['error', 'ERROR'],
  ] as const) {
    const original = console[method].bind(console)
    console[method] = (...args: unknown[]) => {
      original(...args)
      appLog(level, 'main', format(...args))
    }
  }
  process.on('uncaughtException', (error) => {
    appLog('ERROR', 'main', `uncaught: ${error.stack ?? error.message}`)
    flushAppLogSync()
  })
  app.on('will-quit', flushAppLogSync)
  ipcMain.on('applog:write', (_event, level: unknown, target: unknown, message: unknown) => {
    if (typeof message !== 'string') return
    const l = level === 'ERROR' || level === 'WARN' ? level : 'INFO'
    appLog(l, typeof target === 'string' ? target : 'page', message.slice(0, 4000))
  })
  app.on('render-process-gone', (_event, _contents, details) =>
    appLog('ERROR', 'page', `the page went away: ${details.reason}`),
  )
  appLog('INFO', 'app', `Aries ${app.getVersion()} started${app.isPackaged ? '' : ' (development)'}`)
}

let hold: { id: number; display: boolean } | null = null

export function keepAwake(want: { display: boolean } | null): void {
  if (hold && want && hold.display === want.display) return
  if (hold) {
    powerSaveBlocker.stop(hold.id)
    hold = null
  }
  if (!want) return
  const id = powerSaveBlocker.start(want.display ? 'prevent-display-sleep' : 'prevent-app-suspension')
  hold = { id, display: want.display }
}

export const awakeState = (): { display: boolean } | null => (hold ? { display: hold.display } : null)

const SUBSTITUTIONS = [
  'NSAutomaticQuoteSubstitutionEnabled',
  'NSAutomaticDashSubstitutionEnabled',
  'NSAutomaticPeriodSubstitutionEnabled',
  'NSAutomaticCapitalizationEnabled',
]

function keepAsTyped(): void {
  if (process.platform !== 'darwin') return
  for (const key of SUBSTITUTIONS) {
    try {
      systemPreferences.setUserDefault(key, 'boolean', false)
    } catch {}
  }
}

export type { Filed, IssueReport }

export function fileIssue(report: IssueReport, url = process.env.ARIES_FEEDBACK_URL || FEEDBACK_URL): Promise<Filed> {
  return sendIssue(report, url)
}

export function setUpFrame(): void {
  keepLog()
  keepAsTyped()
  ipcMain.on('app:keepAwake', (_event, value: unknown) => {
    keepAwake(value === 'on' ? { display: false } : value === 'display' ? { display: true } : null)
  })
  ipcMain.handle('feedback:file', (_event, report: IssueReport) => {
    if (!report || typeof report.title !== 'string' || typeof report.body !== 'string')
      return { ok: false, reason: 'BadRequest' }
    const attachments = Array.isArray(report.attachments)
      ? report.attachments
          .filter((a) => a && typeof a.name === 'string' && a.bytes instanceof Uint8Array)
          .map((a) => ({ name: a.name, bytes: a.bytes }))
      : []
    return fileIssue({ title: report.title, body: report.body, label: String(report.label ?? ''), attachments })
  })
  ipcMain.on('app:quit', () => app.quit())
  if (process.env.ARIES_E2E) (globalThis as Record<string, unknown>).ariesAwake = awakeState
}
