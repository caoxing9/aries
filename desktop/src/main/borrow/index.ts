import { app, ipcMain } from 'electron'
import type { BorrowAnswer, BorrowAsk } from '../../shared/borrow'
import type { EndpointResult } from '../../shared/bridge'
import { dataPath } from '../bridge/files'
import { serviceEnv } from '../service'
import { sendToAll } from '../window'
import { type Computer, Desk } from './desk'
import { Lender } from './lender'

interface Host {
  endpoint: (host: string) => Promise<EndpointResult>
  nameOf: (host: string) => string | null
  trusted: (host: string) => boolean
  computers: () => Computer[]
  homes: () => string[]
  local: (home: string) => Promise<EndpointResult>
}

const LOOK_AGAIN_MS = 30_000

let lender: Lender | null = null
let desk: Desk | null = null
let next = 1
const asks = new Map<number, { ask: BorrowAsk; answer: (answer: BorrowAnswer) => void }>()

const changed = () => {
  sendToAll('borrow:changed')
}

function ask(what: Omit<BorrowAsk, 'id'>, signal: AbortSignal): Promise<BorrowAnswer> {
  const worker = lender?.workerOf(what.place)
  if (worker) return desk?.ask(worker.home, what, signal) ?? Promise.resolve('no')
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('no')
    const id = next++
    const answer = (value: BorrowAnswer) => {
      if (!asks.delete(id)) return
      signal.removeEventListener('abort', gone)
      changed()
      resolve(value)
    }
    const gone = () => answer('no')
    signal.addEventListener('abort', gone)
    asks.set(id, { ask: { ...what, id }, answer })
    changed()
  })
}

export function startBorrow(host: Host): void {
  lender = new Lender({
    file: dataPath('lent-folders.json'),
    endpoint: host.endpoint,
    nameOf: host.nameOf,
    trusted: host.trusted,
    ask,
    env: () => ({ PATH: '/usr/bin:/bin', ...serviceEnv(process.execPath) }),
    changed,
  })
  const own = lender
  ipcMain.handle('borrow:open', async (_e, computer: string, folder: string) => {
    try {
      return { ok: true, cwd: await own.open(String(computer), String(folder)) }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  })
  ipcMain.handle('borrow:list', () => own.list())
  ipcMain.handle('borrow:close', (_e, id: string) => own.close(String(id)))
  ipcMain.handle('borrow:asks', () => [...asks.values()].map((a) => a.ask))
  ipcMain.handle('borrow:answer', (_e, id: number, answer: unknown) =>
    asks.get(id)?.answer(answer === 'once' || answer === 'always' ? answer : 'no'),
  )
  ipcMain.handle('borrow:setUnasked', (_e, id: string, agentId: string, unasked: unknown) => {
    own.setUnasked(String(id), String(agentId), unasked === true)
    if (unasked !== true) return
    for (const { ask, answer } of [...asks.values()]) if (ask.place === id && ask.agentId === agentId) answer('once')
  })
  desk = new Desk({
    homes: host.homes,
    computers: host.computers,
    local: host.local,
    endpoint: host.endpoint,
    lender: own,
  })
  const again = setInterval(computersChanged, LOOK_AGAIN_MS)
  app.on('before-quit', () => {
    clearInterval(again)
    desk?.stop()
    own.stop()
  })
  own.start()
  desk.refresh()
}

export const computersChanged = (): void => desk?.refresh()

export const forgetComputer = (host: string): void => lender?.forget(host)

export function lentHosts(): Set<string> {
  return new Set(lender?.list().map((l) => l.host) ?? [])
}
