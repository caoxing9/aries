// Agents of other computers on folders of this one, for the app: the
// folders served (`./lender`), and what the user is asked, shown in every
// window until one answers.

import { app, BrowserWindow, ipcMain } from 'electron'
import type { BorrowAnswer, BorrowAsk } from '../../shared/borrow'
import type { EndpointResult } from '../../shared/bridge'
import { dataPath } from '../bridge/files'
import { serviceEnv } from '../service'
import { Lender } from './lender'

interface Host {
  endpoint: (host: string) => Promise<EndpointResult>
  nameOf: (host: string) => string | null
  trusted: (host: string) => boolean
}

let lender: Lender | null = null
let next = 1
const asks = new Map<number, { ask: BorrowAsk; answer: (answer: BorrowAnswer) => void }>()

const changed = () => {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('borrow:changed')
}

function ask(what: Omit<BorrowAsk, 'id'>, signal: AbortSignal): Promise<BorrowAnswer> {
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
  let env: NodeJS.ProcessEnv | undefined
  lender = new Lender({
    file: dataPath('lent-folders.json'),
    endpoint: host.endpoint,
    nameOf: host.nameOf,
    trusted: host.trusted,
    ask,
    env: () => (env ??= { PATH: '/usr/bin:/bin', ...serviceEnv(process.execPath) }),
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
    // What it waits for now is allowed with it.
    for (const { ask, answer } of [...asks.values()]) if (ask.place === id && ask.agentId === agentId) answer('once')
  })
  app.on('before-quit', () => own.stop())
  own.start()
}

/** A computer was removed: its agents have nothing here any more. */
export const forgetComputer = (host: string): void => lender?.forget(host)
