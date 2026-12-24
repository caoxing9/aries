// The app's connection to its service, with the conversations on this
// computer's folders that agents of other computers have (`hosts/borrow`).
// Those conversations are kept by the other computer's service; here they
// are in this one's project, beside its own: their records are read as this
// computer's (its project, its folder), what is asked of one of them goes to
// the service it is on, and what is asked of the folder (its files, changes,
// terminals) to this one's.

import { type ConnState, type EventListener, ServiceClient, ServiceError } from '@aries/core/client'
import type { Project } from '@aries/core/model'
import { t, tf } from '@/i18n'
import type { BorrowAnswer, BorrowAsk, LentFolder } from '../../../shared/borrow'

type Json = Record<string, unknown>

/** A connection to another computer's service (the sidebar's). */
export interface GuestLink {
  readonly state: ConnState
  request(type: string, body?: Json, timeoutMs?: number): Promise<Json>
  send(type: string, body?: Json): void
  onEvent(listener: EventListener): () => void
  onState(listener: (state: ConnState) => void): () => void
}

/** What there is of other computers' agents here. */
export interface Guests {
  /** This computer's service is the one in use: nothing of the rest is shown on another's. */
  here: boolean
  /** The folders they work on. */
  places: LentFolder[]
  /** The computers connected to, by host id. */
  links: Record<string, GuestLink>
  /** This computer's projects: a folder is shown in its own. */
  projects: Project[]
  /** What waits for the user's answer. */
  asks: BorrowAsk[]
}

interface Held {
  host: string
  place: string
  /** As the other computer's service has it. */
  raw: Json
}

/** The id of a permission that is this computer's question, not the other's. */
const ASK = 'borrow:'
export const isLentAsk = (permissionId: string): boolean => permissionId.startsWith(ASK)

/** The mode in which nothing is asked (Claude Code's, the only agent lent). */
const BYPASS = 'bypassPermissions'

const AGENT_EVENTS = new Set([
  'agent_stream',
  'agent.timeline.replacement',
  'agent_permission_request',
  'agent_permission_resolved',
  'agent_attention_required',
  'agent.provider_subagents.update',
  'agent.background_work.update',
])

const CACHE = 'aries.lent-conversations'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const objectOf = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** The place a folder of another computer's service was made for (`<home>/borrowed/<id>/<name>`). */
export const placeIn = (directory: string): string | null =>
  /[\\/]borrowed[\\/]([0-9a-f]{32})(?:[\\/]|$)/.exec(directory)?.[1] ?? null

/** What a command or a path holds that would not show, or would show it otherwise than it is, shown as what it is. */
export const visible = (text: string): string =>
  text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`)

/** What the user should know before they allow it. */
export function askWarning(ask: BorrowAsk): string {
  if (ask.kind === 'read') return t('Its contents go to that computer and to the model')
  if (ask.outside) return t('It runs as you, with all your files and sign-ins, not only in this folder')
  if (ask.signIn) return t('It runs with your git sign-in, which that computer does not get')
  if (ask.network && ask.secrets)
    return t('With the network and your files with secrets, such as .env: it can send them anywhere')
  if (ask.network) return t('With the network: it can send what it reads anywhere')
  return t('It can read files with secrets, such as .env: what it prints goes to that computer and to the model')
}

/** What such an agent wants, as the conversation's card asks it. */
function permission(ask: BorrowAsk): Json {
  const command = ask.kind === 'command'
  const at = ask.cwd === '.' ? ask.folder : `${ask.folder}/${ask.cwd}`
  return {
    id: `${ASK}${ask.id}`,
    kind: 'tool',
    name: command ? 'folder_run' : 'folder_read',
    title: command
      ? tf('The agent of “{}” wants to run a command here', ask.computer)
      : tf('The agent of “{}” wants to read a file that may hold secrets', ask.computer),
    description: visible(ask.text),
    detail: command
      ? { type: 'shell', command: visible(ask.text), cwd: at }
      : { type: 'read', filePath: visible(ask.text) },
    warning: askWarning(ask),
    actions: [
      { id: 'once', label: 'Allow', behavior: 'allow' },
      ...(command && !ask.network
        ? [{ id: 'always', label: 'Allow all in this conversation', behavior: 'allow' }]
        : []),
      { id: 'no', label: 'Deny', behavior: 'deny' },
    ],
  }
}

export class AppClient extends ServiceClient {
  private guests: Guests = { here: false, places: [], links: {}, projects: [], asks: [] }
  private readonly links = new Map<string, { link: GuestLink; off: () => void }>()
  private readonly workspaces = new Map<string, Held>()
  private readonly agents = new Map<string, Held>()
  /** The ids this computer's service uses: another's record is never taken for one of them. */
  private readonly own = new Set<string>()
  /** The conversations whose rows come live, by the computer they are on. */
  private readonly watched = new Map<string, string[]>()
  private readonly changes = new Set<() => void>()
  /** The places whose conversations known from before were looked up. */
  private readonly recalled = new Set<string>()
  /** Answers one of this computer's questions. */
  answer: (id: number, answer: BorrowAnswer) => void = () => {}
  /** Has this computer ask nothing for conversation `agentId` on folder `place`, or ask again. */
  setUnasked: (place: string, agentId: string, unasked: boolean) => void = () => {}

  constructor(...args: ConstructorParameters<typeof ServiceClient>) {
    super(...args)
    // Another service, maybe: its ids are learnt anew, and what was not taken for them looked at again.
    this.onState((state) => {
      if (state.status !== 'open') return
      this.own.clear()
      this.recalled.clear()
      this.recall()
      for (const host of this.links.keys()) void this.load(host)
    })
  }

  /** Called when the conversations of other computers' agents here changed. */
  onGuests(listener: () => void): () => void {
    this.changes.add(listener)
    return () => this.changes.delete(listener)
  }

  /** The computer whose agent conversation or workspace `id` has; none, this one's. */
  hostOf(id: string | undefined): string | null {
    return id ? ((this.agents.get(id) ?? this.workspaces.get(id))?.host ?? null) : null
  }

  /** Every conversation and workspace here that is on another computer: its host, by their id. */
  guestIds(): Record<string, string> {
    return Object.fromEntries([...this.agents, ...this.workspaces].map(([id, held]) => [id, held.host]))
  }

  /** The conversation `ask` is asked in; none here, when it is to be asked otherwise. */
  agentAsking(ask: BorrowAsk): string | null {
    if (this.agents.get(ask.agentId)?.place === ask.place) return ask.agentId
    for (const [id, held] of this.agents) if (held.place === ask.place && !held.raw.parentAgentId) return id
    return null
  }

  setGuests(next: Guests): void {
    const before = this.guests
    this.guests = next
    // Gone: the folder taken back, its project removed, the computer in use another.
    for (const [id, held] of this.agents) if (!this.projectOf(held)) this.dropAgent(id)
    for (const [id, held] of this.workspaces) if (!this.projectOf(held)) this.dropWorkspace(id)
    this.recall()
    for (const [host, kept] of this.links)
      if (next.links[host] !== kept.link || !next.places.some((p) => p.host === host)) {
        kept.off()
        this.links.delete(host)
        this.watched.delete(host)
      }
    for (const host of new Set(next.places.map((p) => p.host))) {
      const link = next.links[host]
      if (!link) continue
      if (!this.links.has(host)) this.attach(host, link)
      // A place, or the project it is in, that was not known when its records came.
      else if (next.places !== before.places || next.projects !== before.projects) void this.load(host)
    }
    if (next.asks !== before.asks)
      for (const id of new Set([...before.asks, ...next.asks].map((a) => this.agentAsking(a)))) if (id) this.tell(id)
    this.changed()
  }

  /** The answer to a request to computer `host`, its records shown here; `modeId`: chosen here for the conversation it made. */
  admit(host: string, payload: Json, modeId?: string): Json {
    const workspace = objectOf(payload.workspace)
    const agent = objectOf(payload.agent)
    const shown = { ...payload }
    if (workspace) shown.workspace = this.admitWorkspace(host, workspace) ?? workspace
    if (agent) shown.agent = this.admitAgent(host, agent) ?? agent
    if (agent && modeId) this.chose(str(agent.id), modeId)
    if (workspace || agent) this.changed()
    return shown
  }

  // -------------------------------------------------------------------------
  // What the app asks and is told

  override async request<T extends Json = Json>(type: string, body: Json = {}, timeoutMs?: number): Promise<T> {
    if (type === 'agent.timeline.set_subscription.request') {
      const ids = listOf(body.agentIds).map(str)
      this.watch(ids.filter((id) => this.agents.has(id)))
      return super.request<T>(type, { ...body, agentIds: ids.filter((id) => !this.agents.has(id)) }, timeoutMs)
    }
    const held = this.heldBy(body)
    if (held) return this.askGuest(held, type, body, timeoutMs) as Promise<T>
    const payload = await super.request<T>(type, body, timeoutMs)
    if (type === 'fetch_workspaces_request' || type === 'fetch_agents_request') {
      const agents = type === 'fetch_agents_request'
      const entries = listOf(payload.entries)
      for (const e of entries) this.owned(str((objectOf(objectOf(e)?.agent) ?? objectOf(e))?.id))
      const guests = agents
        ? [...this.agents.values()].map((h) => ({ agent: this.agentHere(h) }))
        : [...this.workspaces.values()].map((h) => this.workspaceHere(h))
      return { ...payload, entries: [...entries, ...guests] }
    }
    return payload
  }

  override send(type: string, body: Json = {}): void {
    const asked = str(body.requestId)
    if (type.startsWith('agent_permission_') && asked.startsWith(ASK)) {
      if (type !== 'agent_permission_response') return
      const response = objectOf(body.response)
      const allowed = response?.behavior === 'allow'
      const answer = !allowed ? 'no' : response.selectedActionId === 'always' ? 'always' : 'once'
      this.answer(Number(asked.slice(ASK.length)), answer)
      return
    }
    const held = this.heldBy(body)
    if (held) this.guests.links[held.host]?.send(type, body)
    else super.send(type, body)
  }

  protected override deliver(type: string, payload: Json): void {
    if (payload.kind === 'upsert') {
      if (type === 'agent_update') this.owned(str(objectOf(payload.agent)?.id))
      else if (type === 'workspace_update') this.owned(str(objectOf(payload.workspace)?.id))
    }
    super.deliver(type, payload)
  }

  private owned(id: string): void {
    if (!id) return
    this.own.add(id)
    this.agents.delete(id)
    this.workspaces.delete(id)
  }

  /** The record of another computer a message is about; what names a folder is about this one's. */
  private heldBy(body: Json): Held | undefined {
    const agent = this.agents.get(str(body.agentId))
    if (agent) return agent
    return typeof body.cwd === 'string' ? undefined : this.workspaces.get(str(body.workspaceId))
  }

  /** The user chose, here, the mode of a conversation: what this computer asks of it goes by that. */
  private chose(agentId: string, modeId: string): void {
    const held = this.agents.get(agentId)
    if (held) this.setUnasked(held.place, agentId, modeId === BYPASS)
  }

  private async askGuest(held: Held, type: string, body: Json, timeoutMs?: number): Promise<Json> {
    const link = this.guests.links[held.host]
    if (link?.state.status !== 'open') {
      const name = this.guests.places.find((p) => p.id === held.place)?.computer ?? ''
      throw new ServiceError(tf('“{}” is not connected', name))
    }
    // Files are uploaded to this computer's service: the other has none of them.
    if (listOf(body.attachments).length)
      throw new ServiceError(
        t("Another computer's agent takes pictures, but no other files yet: name the file in the project instead"),
      )
    const config = objectOf(body.config)
    const there = str(this.workspaces.get(str(body.workspaceId))?.raw.workspaceDirectory)
    const sent = config && there ? { ...body, config: { ...config, cwd: there } } : body
    if (type !== 'set_agent_mode_request')
      return this.admit(held.host, await link.request(type, sent, timeoutMs), str(config?.modeId))
    const agentId = str(body.agentId)
    this.chose(agentId, str(body.modeId))
    try {
      return this.admit(held.host, await link.request(type, sent, timeoutMs))
    } catch (error) {
      // Its mode is not that one: asked as before.
      this.setUnasked(held.place, agentId, false)
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // The other computers

  private attach(host: string, link: GuestLink): void {
    const offs: (() => void)[] = []
    // Known first: one that is open says so at once, and is asked for its records.
    this.links.set(host, { link, off: () => offs.forEach((off) => off()) })
    offs.push(link.onEvent((type, payload) => this.heard(host, type, payload)))
    offs.push(
      link.onState((state) => {
        if (state.status === 'open') void this.load(host)
      }),
    )
  }

  /** Its records as they are now, and the open conversation's rows again. */
  private async load(host: string): Promise<void> {
    const link = this.links.get(host)?.link
    if (link?.state.status !== 'open') return
    try {
      const page = { page: { limit: 500 } }
      const [workspaces, agents] = await Promise.all([
        link.request('fetch_workspaces_request', page),
        link.request('fetch_agents_request', page),
      ])
      if (this.links.get(host)?.link !== link) return
      const there = new Set<string>()
      for (const e of listOf(workspaces.entries)) {
        const raw = objectOf(e)
        if (raw && this.admitWorkspace(host, raw)) there.add(str(raw.id))
      }
      for (const e of listOf(agents.entries)) {
        const raw = objectOf(objectOf(e)?.agent) ?? objectOf(e)
        if (raw && this.admitAgent(host, raw)) there.add(str(raw.id))
      }
      for (const [id, held] of this.agents) if (held.host === host && !there.has(id)) this.dropAgent(id)
      for (const [id, held] of this.workspaces) if (held.host === host && !there.has(id)) this.dropWorkspace(id)
      this.changed()
      const watched = this.watched.get(host) ?? []
      if (!watched.length) return
      await link.request('agent.timeline.set_subscription.request', { agentIds: watched })
      for (const agentId of watched) super.deliver('agent.timeline.replacement', { agentId })
    } catch {
      // Gone meanwhile: again when it is back.
    }
  }

  private heard(host: string, type: string, payload: Json): void {
    if (type === 'workspace_update' || type === 'agent_update') {
      const workspace = type === 'workspace_update'
      if (payload.kind === 'upsert') {
        const raw = objectOf(workspace ? payload.workspace : payload.agent)
        if (raw && (workspace ? this.admitWorkspace(host, raw) : this.admitAgent(host, raw))) this.changed()
      } else if (payload.kind === 'remove') {
        const id = str(workspace ? payload.id : payload.agentId)
        if ((workspace ? this.workspaces : this.agents).get(id)?.host !== host) return
        if (workspace) this.dropWorkspace(id)
        else this.dropAgent(id)
        this.changed()
      }
    } else if (AGENT_EVENTS.has(type) && this.agents.get(str(payload.agentId))?.host === host)
      super.deliver(type, payload)
  }

  private watch(ids: string[]): void {
    for (const [host, { link }] of this.links) {
      const theirs = ids.filter((id) => this.agents.get(id)?.host === host).sort()
      const before = this.watched.get(host) ?? []
      if (theirs.join() === before.join()) continue
      this.watched.set(host, theirs)
      if (link.state.status === 'open')
        link.request('agent.timeline.set_subscription.request', { agentIds: theirs }).catch(() => {})
    }
  }

  // -------------------------------------------------------------------------
  // Their records, as this computer's

  private placeOf(held: Held): LentFolder | undefined {
    return this.guests.places.find((p) => p.id === held.place && p.host === held.host)
  }

  private projectOf(held: Held): Project | undefined {
    const place = this.placeOf(held)
    return place && this.guests.projects.find((p) => p.rootPath === place.path)
  }

  private admitWorkspace(host: string, raw: Json): Json | null {
    const id = str(raw.id)
    const place = placeIn(str(raw.workspaceDirectory))
    if (!id || !place || this.own.has(id)) return null
    const held = { host, place, raw }
    if (!this.projectOf(held)) return null
    this.workspaces.set(id, held)
    const workspace = this.workspaceHere(held)
    super.deliver('workspace_update', { kind: 'upsert', workspace })
    return workspace
  }

  private admitAgent(host: string, raw: Json): Json | null {
    const id = str(raw.id)
    const beside = this.workspaces.get(str(raw.workspaceId))
    const place = placeIn(str(raw.cwd)) ?? (beside?.host === host ? beside.place : null)
    if (!id || !place || this.own.has(id)) return null
    const held = { host, place, raw }
    if (!this.projectOf(held)) return null
    // It left that mode over there (a plan was approved, say): asked again. Never the other way round.
    if (this.agents.get(id)?.raw.currentModeId === BYPASS && raw.currentModeId !== BYPASS)
      this.setUnasked(place, id, false)
    this.agents.set(id, held)
    return this.tell(id)
  }

  /** Conversation `id` as it is now, told to the app. */
  private tell(id: string): Json | null {
    const held = this.agents.get(id)
    if (!held) return null
    const agent = this.agentHere(held)
    super.deliver('agent_update', { kind: 'upsert', agent })
    return agent
  }

  private workspaceHere(held: Held): Json {
    const project = this.projectOf(held)
    const { diffStat: _diff, gitRuntime: _git, ...raw } = held.raw
    return {
      ...raw,
      projectId: project?.id,
      projectDisplayName: project?.name,
      projectRootPath: project?.rootPath,
      workspaceDirectory: project?.rootPath,
      workspaceKind: project?.kind === 'git' ? 'local_checkout' : 'directory',
    }
  }

  private agentHere(held: Held): Json {
    const id = str(held.raw.id)
    // The other computer cannot put a question of its own under this one's name.
    const theirs = listOf(held.raw.pendingPermissions).filter((p) => !str(objectOf(p)?.id).startsWith(ASK))
    const mine = this.guests.asks.filter((a) => this.agentAsking(a) === id).map(permission)
    return { ...held.raw, cwd: this.projectOf(held)?.rootPath, pendingPermissions: [...mine, ...theirs] }
  }

  private dropAgent(id: string): void {
    this.agents.delete(id)
    super.deliver('agent_update', { kind: 'remove', agentId: id })
  }

  private dropWorkspace(id: string): void {
    this.workspaces.delete(id)
    super.deliver('workspace_update', { kind: 'remove', id })
  }

  // -------------------------------------------------------------------------
  // Kept, so that they are listed while the computer they are on is away

  private saving: ReturnType<typeof setTimeout> | null = null

  private changed(): void {
    for (const listener of this.changes) listener()
    this.saving ??= setTimeout(() => {
      this.saving = null
      this.keep()
    }, 1000)
  }

  private keep(): void {
    const { here, places, projects } = this.guests
    if (!here || !projects.length) return
    const ids = new Set(places.map((p) => p.id))
    const kept = {
      workspaces: [...this.workspaces.values()].filter((h) => ids.has(h.place)),
      agents: [...this.agents.values()].filter((h) => ids.has(h.place)),
    }
    try {
      if (ids.size) localStorage.setItem(CACHE, JSON.stringify(kept))
      else localStorage.removeItem(CACHE)
    } catch {
      // No room, or no storage: they are listed once the computer is reached.
    }
  }

  /** The conversations known from before of the places that have none now. */
  private recall(): void {
    if (!this.guests.projects.length) return
    const missing = this.guests.places.filter((p) => !this.recalled.has(p.id))
    if (!missing.length) return
    for (const p of missing) this.recalled.add(p.id)
    let kept: Json | null = null
    try {
      kept = objectOf(JSON.parse(localStorage.getItem(CACHE) ?? 'null'))
    } catch {
      return
    }
    const ids = new Set(missing.map((p) => p.id))
    for (const [list, admit] of [
      [kept?.workspaces, (h: string, raw: Json) => this.admitWorkspace(h, raw)],
      [kept?.agents, (h: string, raw: Json) => this.admitAgent(h, { ...raw, status: 'idle', pendingPermissions: [] })],
    ] as const)
      for (const e of listOf(list)) {
        const held = objectOf(e)
        const raw = objectOf(held?.raw)
        if (held && raw && ids.has(str(held.place))) admit(str(held.host), raw)
      }
  }
}
