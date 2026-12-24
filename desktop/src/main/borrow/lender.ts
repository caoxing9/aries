// Folders of this computer that agents of other computers work on: each made
// by starting a conversation there with a folder here (`open`), and served
// over a connection of its own to that computer's service while the app is
// open. The service passes each tool call on (`borrow.call`,
// crates/aries-service/src/borrow.rs); it is done here, in the folder, or
// refused, and answered with `borrow/result`.
//
// A command kept to the folder runs without asking, as its files are changed.
// The user is asked before one that has the network, or their git sign-in,
// and before a file that holds secrets by its name is read, by a command or
// not, unless they set the conversation to skip that (its mode, Bypass).
//
// A computer the user trusts fully may have commands run as they would run
// them (`runFree`): one that asks for it (`outside`) once they allow it, and
// every one in Bypass. All that is decided here, by what was chosen in this
// app, whatever the other computer says.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { EndpointResult } from '../../shared/bridge'
import type { BorrowAnswer, BorrowAsk, LentFolder } from '../../shared/borrow'
import { isObject, readJson, str, writePrivate } from '../bridge/files'
import { Folder, isSecret, Refused } from './folder'
import { REMOTE_HINT, remoteCommand } from './git'
import { run, runFree, runRemote } from './sandbox'

type Json = Record<string, unknown>

export interface LenderOptions {
  /** The file the folders are kept in. */
  file: string
  /** Where computer `host` is reached. */
  endpoint: (host: string) => Promise<EndpointResult>
  /** What computer `host` is called; `null`: it is no longer one of ours. */
  nameOf: (host: string) => string | null
  /** Whether the user trusts computer `host` with all of this one. */
  trusted: (host: string) => boolean
  /** Asks the user; `signal`: no longer waited for. */
  ask: (ask: Omit<BorrowAsk, 'id'>, signal: AbortSignal) => Promise<BorrowAnswer>
  /** The user's variables, for commands. */
  env: () => NodeJS.ProcessEnv
  changed?: () => void
  /** The longest wait before a computer that is away is tried again. */
  retryMs?: number
}

interface Lent {
  id: string
  host: string
  folder: string
  /** As the app named it. */
  path: string
  at: number
  used: number
  /** Its conversations the user set, in this app, to ask nothing. */
  unasked: string[]
}

const NO = 'The user did not allow it. Do not try it another way: say what you need it for, or go on without it.'

const KEPT_HINT =
  'Files that hold secrets by their name, such as .env, are read only with secrets: true (Bun, which reads .env by itself, ends without a word when it cannot), and a server or a connection, also to this computer itself, needs network: true. The user is asked for either.'

const NOT_TRUSTED =
  'Only an agent of a computer the user trusts fully runs commands outside the folder. If you need one, tell them what for: they can turn that on in Settings → Connections, or run it themselves.'
const OUTSIDE_HINT = 'With outside: true a command runs as the user, not kept to the folder; they are asked.'

export class Lender {
  private lent: Lent[]
  private readonly links = new Map<string, Link>()
  /** The conversations whose commands may read secrets without asking, until the app quits. */
  private readonly trusted = new Set<string>()

  constructor(private readonly options: LenderOptions) {
    const v = readJson(options.file)
    this.lent = (Array.isArray(v) ? v : []).flatMap((x): Lent[] => {
      if (!isObject(x)) return []
      const [id, host, folder] = [str(x.id), str(x.host), str(x.folder)]
      const at = typeof x.at === 'number' ? x.at : 0
      const used = typeof x.used === 'number' ? x.used : at
      const unasked = (Array.isArray(x.unasked) ? x.unasked : []).flatMap((a) => str(a) ?? [])
      return id && host && folder ? [{ id, host, folder, path: str(x.path) ?? folder, at, used, unasked }] : []
    })
  }

  /** Serves the folders kept from before. */
  start(): void {
    for (const host of new Set(this.lent.map((l) => l.host)))
      this.link(host)
        .serve()
        .catch(() => {})
  }

  stop(): void {
    for (const link of this.links.values()) link.stop()
    this.links.clear()
  }

  /** Makes a place on computer `host` for a conversation on `path` here; where it runs there. */
  async open(host: string, path: string): Promise<string> {
    const folder = await Folder.at(path)
    const link = this.link(host)
    const name = folder.root.split(/[\\/]/).filter(Boolean).at(-1) ?? 'folder'
    const made = await link.request({ type: 'borrow/open', name })
    const [id, cwd] = [str(made.id), str(made.cwd)]
    if (!id || !cwd) throw new Error('The other computer gave no place for the folder')
    this.lent.push({ id, host, folder: folder.root, path, at: Date.now(), used: Date.now(), unasked: [] })
    this.save()
    try {
      await link.serve()
    } catch (error) {
      this.close(id)
      throw error
    }
    return cwd
  }

  /** Takes a folder back: its conversation can no longer use it. */
  close(id: string): void {
    const gone = this.lent.find((l) => l.id === id)
    if (!gone) return
    this.lent = this.lent.filter((l) => l !== gone)
    this.trusted.delete(id)
    this.save()
    this.links.get(gone.host)?.taken(id)
    if (!this.lent.some((l) => l.host === gone.host)) this.drop(gone.host)
    else
      this.links
        .get(gone.host)
        ?.serve()
        .catch(() => {})
  }

  /** The user set conversation `agentId` on folder `id` to ask nothing, or to ask again. */
  setUnasked(id: string, agentId: string, unasked: boolean): void {
    const lent = this.lent.find((l) => l.id === id)
    if (!lent || !agentId || lent.unasked.includes(agentId) === unasked) return
    lent.unasked = unasked ? [...lent.unasked, agentId] : lent.unasked.filter((a) => a !== agentId)
    this.save()
  }

  /** Computer `host` is no longer one of ours: nor are its agents. */
  forget(host: string): void {
    for (const l of this.lent.filter((x) => x.host === host)) this.close(l.id)
  }

  list(): LentFolder[] {
    return this.lent.map((l) => ({
      id: l.id,
      host: l.host,
      folder: l.folder,
      path: l.path,
      computer: this.options.nameOf(l.host) ?? '',
      used: l.used,
      connected: this.links.get(l.host)?.open ?? false,
    }))
  }

  private save(): void {
    writePrivate(this.options.file, this.lent)
    this.options.changed?.()
  }

  private drop(host: string): void {
    this.links.get(host)?.stop()
    this.links.delete(host)
  }

  private link(host: string): Link {
    let link = this.links.get(host)
    if (!link) {
      link = new Link(
        () => this.options.endpoint(host),
        () => this.lent.filter((l) => l.host === host).map((l) => l.id),
        (call, signal) => this.call(host, call, signal),
        () => this.options.changed?.(),
        this.options.retryMs ?? 60_000,
      )
      this.links.set(host, link)
    }
    return link
  }

  /** What an agent of computer `host` asked for, done. */
  private async call(host: string, call: Json, signal: AbortSignal): Promise<string> {
    // A computer's calls are for the folders it was given, not another's.
    const lent = this.lent.find((l) => l.id === call.id && l.host === host)
    if (!lent) throw new Refused('This folder is no longer shared with this conversation')
    if (Date.now() - lent.used > 60_000) {
      lent.used = Date.now()
      this.save()
    }
    const folder = await Folder.at(lent.folder)
    if (folder.root !== lent.folder) throw new Refused('The folder is no longer there')
    const args = isObject(call.args) ? call.args : {}
    const asked = {
      place: lent.id,
      agentId: str(call.agentId) ?? '',
      computer: this.options.nameOf(host) ?? '',
      folder: lent.folder,
      conversation: (str(call.title) ?? '').slice(0, 120),
    }
    const unasked = lent.unasked.includes(asked.agentId)
    switch (call.tool) {
      case 'folder_list':
        return folder.list(args)
      case 'folder_search':
        return folder.search(args, signal)
      case 'folder_read': {
        const path = await folder.resolve(args.path)
        // By either name, when it is reached through a link.
        if (!unasked && (isSecret(path) || isSecret(String(args.path ?? '')))) {
          const what = {
            kind: 'read' as const,
            text: folder.show(path),
            cwd: '.',
            network: false,
            secrets: true,
            signIn: false,
            outside: false,
          }
          if ((await this.options.ask({ ...asked, ...what }, signal)) === 'no') throw new Refused(NO)
        }
        return folder.read(args)
      }
      case 'folder_write':
        return folder.write(args)
      case 'folder_edit':
        return folder.edit(args)
      case 'folder_run': {
        const command = str(args.command)?.trim()
        if (!command || command.length > 8000) throw new Refused('command is missing, or too long')
        const cwd = await folder.directory(args.path)
        const network = args.network === true
        const seconds = typeof args.timeout === 'number' && args.timeout > 0 ? Math.min(600, args.timeout) : 120
        const env = this.options.env()
        const how = { root: folder.root, cwd, timeout: seconds, env, signal }
        const trusted = this.options.trusted(host)
        if (args.outside === true && !trusted) throw new Refused(NOT_TRUSTED)
        if (trusted && (unasked || args.outside === true)) {
          if (!unasked) {
            const all = { network: true, secrets: true, signIn: false, outside: true }
            const what = { ...asked, kind: 'command' as const, text: command, cwd: folder.show(cwd), ...all }
            if ((await this.options.ask(what, signal)) === 'no') throw new Refused(NO)
          }
          // Taken back, trusted no longer, or given up, while the user was asked.
          if (signal.aborted || !this.lent.includes(lent) || !this.options.trusted(host)) throw new Refused('Stopped')
          return runFree(command, how)
        }
        const remote = await remoteCommand(command, folder.root, env)
        // The network, and the user's sign-in, are asked for each time.
        const secrets = !remote && (args.secrets === true || (!network && this.trusted.has(lent.id)))
        if (!unasked && (remote || network || (secrets && !this.trusted.has(lent.id)))) {
          const answer = await this.options.ask(
            {
              ...asked,
              kind: 'command',
              text: command,
              cwd: folder.show(cwd),
              network: network || !!remote,
              secrets,
              signIn: !!remote,
              outside: false,
            },
            signal,
          )
          if (answer === 'no') throw new Refused(NO)
          if (answer === 'always' && secrets && !network) this.trusted.add(lent.id)
        }
        // Taken back, or given up, while the user was asked.
        if (signal.aborted || !this.lent.includes(lent)) throw new Refused('Stopped')
        if (remote) return runRemote(remote, how)
        const said = await run({ ...how, command, network, secrets })
        const hints = said.startsWith('Exit code 0')
          ? []
          : [
              ...(/\bgit\b.*\b(push|fetch|pull)\b/.test(command) ? [REMOTE_HINT] : []),
              ...(!secrets && (/not permitted|EPERM|permission ?denied/i.test(said) || existsSync(join(cwd, '.env')))
                ? [KEPT_HINT]
                : []),
              ...(trusted ? [OUTSIDE_HINT] : []),
            ]
        return [said, ...hints.map((hint) => `(${hint})`)].join('\n')
      }
      default:
        throw new Refused('Unknown tool')
    }
  }
}

/** A connection to one computer's service, kept while it has folders of ours. */
class Link {
  private ws: WebSocket | null = null
  private opening: Promise<WebSocket> | null = null
  private stopped = false
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private next = 1
  private readonly waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private readonly calls = new Map<string, { folder: unknown; abort: AbortController }>()

  constructor(
    private readonly endpoint: () => Promise<EndpointResult>,
    private readonly ids: () => string[],
    private readonly call: (call: Json, signal: AbortSignal) => Promise<string>,
    private readonly changed: () => void,
    private readonly retryMs: number,
  ) {}

  get open(): boolean {
    return this.ws !== null
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.ws?.close()
    this.ended()
  }

  /** Folder `id` was taken back: what is under way in it stops. */
  taken(id: string): void {
    for (const c of this.calls.values()) if (c.folder === id) c.abort.abort()
  }

  /** Says which folders are served now; one away is tried again until it answers. */
  async serve(): Promise<void> {
    if (this.ws) await this.request({ type: 'borrow/serve', ids: this.ids() })
    else await this.connect()
  }

  async request(message: Json): Promise<Json> {
    const ws = await this.connect()
    return this.ask(ws, message)
  }

  private ask(ws: WebSocket, message: Json): Promise<Json> {
    const requestId = `b${this.next++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId)
        reject(new Error('The other computer did not answer'))
      }, 20_000)
      this.waiting.set(requestId, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      })
      ws.send(JSON.stringify({ type: 'session', message: { ...message, requestId } }))
    })
  }

  private connect(): Promise<WebSocket> {
    if (this.ws) return Promise.resolve(this.ws)
    this.opening ??= this.dial()
      .then(async (ws) => {
        // Before anything else, so that no call finds its folder unserved.
        await this.ask(ws, { type: 'borrow/serve', ids: this.ids() })
        if (this.stopped || ws.readyState !== WebSocket.OPEN) throw new Error('The connection ended')
        this.ws = ws
        this.failures = 0
        this.changed()
        return ws
      })
      .catch((error: Error) => {
        this.again()
        throw error
      })
      .finally(() => {
        this.opening = null
      })
    return this.opening
  }

  private again(): void {
    if (this.stopped || this.timer || !this.ids().length) return
    const wait = Math.min(this.retryMs, 1000 * 2 ** this.failures++)
    this.timer = setTimeout(() => {
      this.timer = null
      this.connect().catch(() => {})
    }, wait)
  }

  private async dial(): Promise<WebSocket> {
    const at = await this.endpoint()
    if (!at.ok) throw new Error(at.error)
    const ws = new WebSocket(at.endpoint.url, { handshakeTimeout: 15_000, perMessageDeflate: false })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => ws.terminate(), 45_000)
      let heard = Date.now()
      const ping = setInterval(() => {
        if (Date.now() - heard > 35_000) ws.terminate()
        else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }))
      }, 10_000)
      ws.on('open', () => {
        const auth = { kind: 'localCredential', token: at.endpoint.token }
        ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, auth }))
      })
      ws.on('message', (data, binary) => {
        heard = Date.now()
        if (binary) return
        let v: unknown
        try {
          v = JSON.parse(String(data))
        } catch {
          return
        }
        if (!isObject(v)) return
        if (v.type === 'hello.rejected') {
          reject(new Error(str(v.reason) ?? 'The other computer refused'))
          ws.close()
          return
        }
        const message = isObject(v.message) ? v.message : null
        const payload = isObject(message?.payload) ? message.payload : null
        if (!message || !payload) return
        if (payload.status === 'server_info') {
          clearTimeout(timer)
          resolve(ws)
        } else this.heard(ws, String(message.type), payload)
      })
      ws.on('error', (error) => reject(error))
      ws.on('close', () => {
        clearTimeout(timer)
        clearInterval(ping)
        reject(new Error('The other computer could not be reached'))
        if (this.ws !== ws) return
        this.ended()
        this.changed()
        this.again()
      })
    })
  }

  private ended(): void {
    this.ws = null
    for (const w of this.waiting.values()) w.reject(new Error('The connection ended'))
    this.waiting.clear()
    for (const c of this.calls.values()) c.abort.abort()
    this.calls.clear()
  }

  private heard(ws: WebSocket, type: string, payload: Json): void {
    if (type === 'borrow.call') return void this.answer(ws, payload)
    if (type === 'borrow.cancel') return this.calls.get(String(payload.callId))?.abort.abort()
    const id = str(payload.requestId)
    const waiting = id ? this.waiting.get(id) : undefined
    if (!id || !waiting) return
    this.waiting.delete(id)
    if (type !== 'rpc_error') waiting.resolve(payload)
    else waiting.reject(new Error(str(payload.error) ?? 'The other computer refused'))
  }

  private async answer(ws: WebSocket, call: Json): Promise<void> {
    const callId = String(call.callId)
    const abort = new AbortController()
    this.calls.set(callId, { folder: call.id, abort })
    let said: Json
    try {
      said = { text: await this.call(call, abort.signal) }
    } catch (error) {
      // What went wrong on this computer, beyond a refusal, is not told in full.
      said = { error: error instanceof Refused ? error.message : 'It could not be done on the user’s computer' }
    }
    this.calls.delete(callId)
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: 'session', message: { type: 'borrow/result', callId, ...said } }))
  }
}
