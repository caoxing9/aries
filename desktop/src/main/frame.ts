import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { app, ipcMain, powerSaveBlocker, systemPreferences } from 'electron'
import { dataDir } from './bridge/files'
import { redact } from './logtail'

const MAX_BYTES = 1024 * 1024

export const appLogPath = (): string => join(dataDir(), 'aries.log')

function stamp(): string {
  const d = new Date()
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

export function appLog(level: 'INFO' | 'WARN' | 'ERROR', target: string, message: string): void {
  const line = redact(`${stamp()} ${level.padEnd(5)} ${target}: ${message}`, [], homedir())
  const path = appLogPath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    try {
      if (statSync(path).size > MAX_BYTES) renameSync(path, `${path}.1`)
    } catch {}
    appendFileSync(path, `${line}\n`)
  } catch {}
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
  process.on('uncaughtException', (error) => appLog('ERROR', 'main', `uncaught: ${error.stack ?? error.message}`))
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

const FILER = 'ws://47.119.154.134:8443/feedback'

export interface IssueReport {
  title: string
  body: string
  label: string
  attachments?: { name: string; bytes: Uint8Array }[]
}

export type Filed = { ok: true; url: string; withoutAttachments?: boolean } | { ok: false; reason: string }

export function fileIssue(report: IssueReport, url = process.env.ARIES_FEEDBACK_URL || FILER): Promise<Filed> {
  const files = report.attachments ?? []
  const bytes = files.reduce((n, f) => n + f.bytes.byteLength, 0)
  const wait = Math.min(25_000 + bytes / 20, 300_000)
  return new Promise((resolve) => {
    let done = false
    const finish = (result: Filed) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Unreachable' }), wait)
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch {
      clearTimeout(timer)
      resolve({ ok: false, reason: 'Unreachable' })
      return
    }
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'report',
          title: report.title,
          body: report.body,
          label: report.label,
          ...(files.length ? { attachments: files.map((f) => ({ name: f.name, size: f.bytes.byteLength })) } : {}),
        }),
      )
      for (const f of files) ws.send(f.bytes)
    }
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      try {
        const v = JSON.parse(event.data) as {
          type?: string
          ok?: boolean
          url?: string
          reason?: string
          attachments?: number
        }
        if (v.type !== 'filed') return
        if (v.ok && v.url)
          finish(
            files.length && !v.attachments
              ? { ok: true, url: v.url, withoutAttachments: true }
              : { ok: true, url: v.url },
          )
        else finish({ ok: false, reason: v.reason || 'Unreachable' })
      } catch {}
    }
    ws.onerror = () => finish({ ok: false, reason: 'Unreachable' })
    ws.onclose = () => finish({ ok: false, reason: 'Unreachable' })
  })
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
