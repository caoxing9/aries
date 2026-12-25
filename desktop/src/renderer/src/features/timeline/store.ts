import { create } from 'zustand'
import { t } from '@/i18n'
import { client, notify, openAgentId, useApp } from '@/store/app'
import {
  closeExplorerTab,
  EXPLORER_FITS,
  newPanelTab,
  openPanel,
  panelOfTab,
  showExplorerTab,
  useLayout,
} from '@/store/layout'
import { updateSettings, useSettings } from '@/store/settings'
import { isMainWindow } from '@/lib/window'
import { share } from '@/store/share'
import { shownHere } from './shown'
import { messagePictures } from '@aries/core/conversation'
import { extOf, fileOf, isPicture, nameOf, type Note, type QuotedContext } from '@aries/core/text'

export interface ComposerQuote extends QuotedContext {
  id: string
  agentId: string
  createdAt: number
}

type Json = Record<string, unknown>

export interface FileStat {
  exists: boolean
  dir: boolean
  size: number
}

export interface Browser {
  source: string
  url: string
  title: string
  loading: boolean
  canBack: boolean
  canForward: boolean
}

export interface Artifact {
  path: string
  name: string
  folder: string
  extension: string
  kind: string
  size: number
  modified: number
  width?: number
  height?: number
  agentId?: string
}

interface TimelineUi {
  folds: Record<string, Record<string, boolean>>
  openTools: Record<string, boolean>
  openThoughts: Record<string, boolean>
  notes: Record<string, Note[]>
  quotes: Record<string, ComposerQuote>
  stats: Record<string, FileStat>
  askLink: string | null
  browsers: Record<string, Browser>
  lastBrowser: string | null
  artifacts: Record<string, Artifact[]>
  artifactsProject: boolean
  artifactsKind: string | null
  pickedArtifact: string | null
  viewing: { list: Artifact[]; at: number } | null
  previews: Record<string, Artifact>
  pictures: Record<string, string[]>
  goTo: { agentId: string; index: number; at: number } | null
}

export const NO_PAGE: Browser = { source: '', url: '', title: '', loading: false, canBack: false, canForward: false }

const BROWSERS_KEY = 'aries.browsers'

function loadBrowsers(): Record<string, Browser> {
  if (!isMainWindow || typeof localStorage === 'undefined') return {}
  try {
    const saved = JSON.parse(localStorage.getItem(BROWSERS_KEY) ?? '{}') as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(saved)
        .filter((e): e is [string, string] => typeof e[1] === 'string' && /^https?:/.test(e[1]))
        .filter(([tab]) => useLayout.getState().explorerTabs.includes(tab))
        .map(([tab, url]) => [tab, { ...NO_PAGE, source: url, url }]),
    )
  } catch {
    return {}
  }
}

export const useTimelineUi = create<TimelineUi>(() => ({
  folds: {},
  openTools: {},
  openThoughts: {},
  notes: {},
  quotes: {},
  stats: {},
  askLink: null,
  browsers: loadBrowsers(),
  lastBrowser: null,
  artifacts: {},
  artifactsProject: false,
  artifactsKind: null,
  pickedArtifact: null,
  viewing: null,
  previews: {},
  pictures: {},
  goTo: null,
}))

const set = useTimelineUi.setState
const get = useTimelineUi.getState

share('notes', useTimelineUi, { keys: ['notes'] })
share('quotes', useTimelineUi, { keys: ['quotes'] })

export function setFold(agentId: string, id: string, open: boolean): void {
  set((s) => ({ folds: { ...s.folds, [agentId]: { ...s.folds[agentId], [id]: open } } }))
}

export function toggleTool(callId: string): void {
  set((s) => ({ openTools: { ...s.openTools, [callId]: !s.openTools[callId] } }))
}

export function toggleThought(key: string): void {
  set((s) => ({ openThoughts: { ...s.openThoughts, [key]: !s.openThoughts[key] } }))
}

export function goToRow(agentId: string, index: number): void {
  set({ goTo: { agentId, index, at: Date.now() } })
}

const NO_NOTES: Note[] = []
export const notesOf = (agentId: string): Note[] => get().notes[agentId] ?? NO_NOTES

export function addNote(agentId: string, note: Note): void {
  set((s) => ({ notes: { ...s.notes, [agentId]: [...(s.notes[agentId] ?? []), note] } }))
}

export function setNote(agentId: string, index: number, note: Note): void {
  set((s) => ({ notes: { ...s.notes, [agentId]: (s.notes[agentId] ?? []).map((n, i) => (i === index ? note : n)) } }))
}

export function removeNote(agentId: string, index: number): void {
  set((s) => ({ notes: { ...s.notes, [agentId]: (s.notes[agentId] ?? []).filter((_, i) => i !== index) } }))
}

export function takeNotes(agentId: string): Note[] {
  const list = notesOf(agentId)
  const sent = list.filter((n) => !n.draft)
  if (sent.length) set((s) => ({ notes: { ...s.notes, [agentId]: list.filter((n) => n.draft) } }))
  return sent
}

export function quotesFromRecord(record: Record<string, ComposerQuote>, agentId: string): ComposerQuote[] {
  const out: ComposerQuote[] = []
  for (const q of Object.values(record)) {
    if (q.agentId === agentId) out.push(q)
  }
  if (out.length > 1) out.sort((a, b) => a.createdAt - b.createdAt)
  return out
}

export function hasQuotesFor(record: Record<string, ComposerQuote>, agentId: string): boolean {
  for (const q of Object.values(record)) {
    if (q.agentId === agentId && q.text.trim()) return true
  }
  return false
}

export const quotesOf = (agentId: string): ComposerQuote[] => quotesFromRecord(get().quotes, agentId)

let quoteSeq = 0

export function addQuote(agentId: string, quote: QuotedContext): void {
  const id = crypto.randomUUID()
  const entry: ComposerQuote = { ...quote, id, agentId, createdAt: Date.now() * 1000 + (++quoteSeq % 1000) }
  set((s) => ({ quotes: { ...s.quotes, [id]: entry } }))
}

export function updateQuote(_agentId: string, id: string, text: string): void {
  set((s) => {
    const existing = s.quotes[id]
    if (!existing || existing.text === text) return s
    return { quotes: { ...s.quotes, [id]: { ...existing, text } } }
  })
}

export function removeQuote(_agentId: string, id: string): void {
  set((s) => {
    if (!(id in s.quotes)) return s
    const next = { ...s.quotes }
    delete next[id]
    return { quotes: next }
  })
}

export function consumeQuotes(agentId: string, submitted: readonly { id: string; text: string }[]): void {
  if (!submitted.length) return
  const expected = new Map(submitted.map((q) => [q.id, q.text]))
  set((s) => {
    let changed = false
    const next = { ...s.quotes }
    for (const [id, text] of expected) {
      const cur = next[id]
      if (cur && cur.agentId === agentId && cur.text === text) {
        delete next[id]
        changed = true
      }
    }
    return changed ? { quotes: next } : s
  })
}

export function takeQuotes(agentId: string): ComposerQuote[] {
  const list = quotesOf(agentId)
  const sent = list.filter((q) => q.text.trim())
  if (list.length) {
    set((s) => {
      const next = { ...s.quotes }
      for (const q of list) delete next[q.id]
      return { quotes: next }
    })
  }
  return sent
}

const asking = new Set<string>()
const MAX_STATS_CACHE = 500
const MAX_PICTURES_CACHE = 80

function trimCache<T>(record: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(record)
  if (keys.length <= max) return record
  const next = { ...record }
  for (let i = 0; i < keys.length - max; i++) delete next[keys[i]]
  return next
}

export function statPaths(paths: string[]): void {
  const wanted = paths.filter((p) => !(p in get().stats) && !asking.has(p))
  if (!wanted.length || !window.aries?.files) return
  wanted.forEach((p) => asking.add(p))
  void window.aries.files.stat(wanted).then((list) => {
    wanted.forEach((p) => asking.delete(p))
    set((s) => ({
      stats: trimCache(
        {
          ...s.stats,
          ...Object.fromEntries(wanted.map((p, i) => [p, list[i] ?? { exists: false, dir: false, size: 0 }])),
        },
        MAX_STATS_CACHE,
      ),
    }))
  })
}

const expandHome = (path: string): string => {
  if (!path.startsWith('~/')) return path
  const cwd = Object.values(useApp.getState().workspaces)[0]?.directory ?? ''
  const home = /^\/Users\/[^/]+/.exec(cwd)?.[0]
  return home ? `${home}${path.slice(1)}` : path
}

function previewKind(ext: string): string {
  if (isPicture(ext)) return 'image'
  if (ext === 'html' || ext === 'htm') return 'page'
  if (['mp4', 'mov', 'm4v', 'webm'].includes(ext)) return 'video'
  return 'document'
}

function artifactOfPath(path: string): Artifact {
  const file = expandHome(fileOf(path))
  const name = nameOf(file)
  const ext = extOf(name)
  const at = file.lastIndexOf('/')
  return {
    path: file,
    name,
    folder: at > 0 ? nameOf(file.slice(0, at)) : '',
    extension: ext ? `.${ext}` : '',
    kind: previewKind(ext),
    size: get().stats[fileOf(path)]?.size ?? 0,
    modified: 0,
  }
}

const isFolder = (path: string): boolean => !!get().stats[fileOf(path)]?.dir || fileOf(path).endsWith('/')

export const isPagePath = (path: string): boolean => ['html', 'htm'].includes(extOf(nameOf(fileOf(path))))

export function pressFile(path: string): void {
  if (isPagePath(path)) showPathBeside(path)
  else previewPath(path)
}

export function openPageFromConversation(path: string): boolean {
  if (!isPagePath(path) || !(path.startsWith('/') || path.startsWith('~/'))) return false
  showPathBeside(path)
  return true
}

export function previewPath(path: string): void {
  const artifact = artifactOfPath(path)
  if (isFolder(path) || !shownHere(artifact)) {
    openPath(path)
    return
  }
  set({ viewing: { list: [artifact], at: 0 } })
}

export function showPathBeside(path: string): void {
  if (isPagePath(path) && useSettings.getState().htmlOpen === 'system') {
    openPath(path)
    return
  }
  if (isFolder(path) || !shownHere(artifactOfPath(path))) {
    openPath(path)
    return
  }
  if (window.innerWidth < EXPLORER_FITS) {
    previewPath(path)
    return
  }
  const agentId = openAgentId()
  if (!agentId) return
  set((s) => ({ previews: { ...s.previews, [agentId]: artifactOfPath(path) } }))
  openPanel(PREVIEW_PANEL, 'right')
}

useApp.subscribe((s, prev) => {
  const id = s.view.kind === 'workspace' ? s.view.agentId : undefined
  const was = prev.view.kind === 'workspace' ? prev.view.agentId : undefined
  if (id === was) return
  if (!id || !get().previews[id]) return closeExplorerTab(PREVIEW_PANEL)
  useLayout.setState((l) => ({
    explorerOpen: true,
    explorerTabs: l.explorerTabs.includes(PREVIEW_PANEL) ? l.explorerTabs : [...l.explorerTabs, PREVIEW_PANEL],
    explorerTab: PREVIEW_PANEL,
  }))
})
useLayout.subscribe((l, prev) => {
  const id = openAgentId()
  if (!id || l.explorerTabs.includes(PREVIEW_PANEL) || !prev.explorerTabs.includes(PREVIEW_PANEL)) return
  if (!get().previews[id]) return
  set((s) => {
    const { [id]: _, ...rest } = s.previews
    return { previews: rest }
  })
})

export function openPath(path: string, reveal = false): void {
  const file = fileOf(path)
  if (reveal) {
    void window.aries.revealPath(expandHome(file))
    return
  }
  void window.aries.files.open(file).then((error) => {
    if (error) notify(t('That file is not there'))
  })
}

export const BROWSER_PANEL = 'browser'
export const ARTIFACTS_PANEL = 'artifacts'
export const PREVIEW_PANEL = 'preview'

export function openWebLink(url: string, system = false): void {
  const choice = useSettings.getState().linkOpen
  if (system || choice === 'system') {
    void window.aries.openExternal(url)
    return
  }
  if (choice === 'aries') openInBrowser(url)
  else set({ askLink: url })
}

export function chooseLinkOpen(to: 'aries' | 'system'): void {
  const url = get().askLink
  set({ askLink: null })
  updateSettings({ linkOpen: to })
  if (url) openWebLink(url)
}

export function closeLinkDialog(): void {
  set({ askLink: null })
}

const isBrowserTab = (tab: string | null): tab is string => !!tab && panelOfTab(tab) === BROWSER_PANEL

function browserTab(): string | null {
  const l = useLayout.getState()
  if (l.explorerOpen && isBrowserTab(l.explorerTab)) return l.explorerTab
  const last = get().lastBrowser
  if (last && l.explorerTabs.includes(last)) return last
  return l.explorerTabs.findLast(isBrowserTab) ?? null
}

export function openInBrowser(
  url: string,
  options: { tab?: string; newTab?: boolean; background?: boolean } = {},
): void {
  const tab = options.tab ?? (options.newTab ? null : browserTab()) ?? newPanelTab(BROWSER_PANEL)
  set((s) => ({ browsers: { ...s.browsers, [tab]: { ...(s.browsers[tab] ?? NO_PAGE), source: url, url, title: '' } } }))
  if (!options.background) showExplorerTab(tab)
  else useLayout.setState((l) => ({ explorerTabs: [...l.explorerTabs, tab] }))
}

export function newBrowserTab(): void {
  showExplorerTab(newPanelTab(BROWSER_PANEL))
}

export function toggleBrowser(): void {
  const l = useLayout.getState()
  if (l.explorerOpen && isBrowserTab(l.explorerTab)) closeExplorerTab(l.explorerTab)
  else showExplorerTab(browserTab() ?? newPanelTab(BROWSER_PANEL))
}

export function browserNavigated(tab: string, patch: Partial<Browser>): void {
  set((s) => ({ browsers: { ...s.browsers, [tab]: { ...(s.browsers[tab] ?? NO_PAGE), ...patch } } }))
}

useLayout.subscribe((l, prev) => {
  if (l.explorerTab !== prev.explorerTab && isBrowserTab(l.explorerTab) && get().lastBrowser !== l.explorerTab)
    set({ lastBrowser: l.explorerTab })
  if (l.explorerTabs === prev.explorerTabs) return
  const gone = Object.keys(get().browsers).filter((tab) => !l.explorerTabs.includes(tab))
  if (!gone.length) return
  set((s) => {
    const browsers = { ...s.browsers }
    for (const tab of gone) delete browsers[tab]
    return { browsers, lastBrowser: s.lastBrowser && gone.includes(s.lastBrowser) ? null : s.lastBrowser }
  })
})

if (isMainWindow && typeof localStorage !== 'undefined') {
  useTimelineUi.subscribe((s, prev) => {
    if (s.browsers === prev.browsers) return
    const urls = Object.fromEntries(
      Object.entries(s.browsers)
        .map(([tab, b]) => [tab, b.url || b.source] as const)
        .filter(([, url]) => /^https?:/.test(url)),
    )
    localStorage.setItem(BROWSERS_KEY, JSON.stringify(urls))
  })
}

export function addressUrl(typed: string): string | null {
  const s = typed.trim()
  if (!s) return null
  if (s.includes('://') || s.startsWith('about:')) return s
  const host = s.split(/[/?#]/)[0] ?? ''
  const local = host.startsWith('localhost') || host.startsWith('127.') || host.startsWith('0.0.0.0')
  if (!s.includes(' ') && (local || host.includes('.'))) return `${local ? 'http' : 'https'}://${s}`
  return `https://www.google.com/search?q=${encodeURIComponent(s).replace(/%20/g, '+')}`
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

export function artifactOf(v: Json): Artifact | null {
  const path = typeof v.path === 'string' ? v.path : ''
  if (!path) return null
  return {
    path,
    name: String(v.name ?? ''),
    folder: String(v.folder ?? ''),
    extension: String(v.extension ?? ''),
    kind: typeof v.kind === 'string' ? v.kind : 'document',
    size: num(v.sizeBytes) ?? 0,
    modified: num(v.modifiedAt) ?? 0,
    width: num(v.width),
    height: num(v.height),
    agentId: typeof v.agentId === 'string' ? v.agentId : undefined,
  }
}

export const artifactsKey = (agentId: string, project: boolean): string => `${agentId}|${project ? 'project' : 'agent'}`

export function loadArtifacts(): void {
  const agentId = openAgentId()
  if (!agentId) return
  const project = get().artifactsProject
  client
    .request('agent.artifacts.request', { agentId, scope: project ? 'project' : 'agent' })
    .then((p) => {
      const list = (Array.isArray(p.artifacts) ? (p.artifacts as Json[]) : [])
        .map(artifactOf)
        .filter((a): a is Artifact => !!a)
      set((s) => ({ artifacts: { ...s.artifacts, [artifactsKey(agentId, project)]: list } }))
    })
    .catch(() =>
      set((s) => ({
        artifacts: {
          ...s.artifacts,
          [artifactsKey(agentId, project)]: s.artifacts[artifactsKey(agentId, project)] ?? [],
        },
      })),
    )
}

export function setArtifactsScope(project: boolean): void {
  set({ artifactsProject: project, pickedArtifact: null })
  loadArtifacts()
}

export function setArtifactsKind(kind: string | null): void {
  set({ artifactsKind: kind })
}

export function pickArtifact(path: string | null): void {
  set({ pickedArtifact: path })
}

export function viewArtifacts(list: Artifact[], path: string): void {
  const pressed = list.find((a) => a.path === path)
  if (pressed && !shownHere(pressed)) {
    openPath(path)
    return
  }
  const at = Math.max(
    0,
    list.findIndex((a) => a.path === path),
  )
  set({ viewing: { list, at } })
}

export function stepArtifact(by: number): void {
  set((s) =>
    s.viewing
      ? { viewing: { ...s.viewing, at: Math.min(s.viewing.list.length - 1, Math.max(0, s.viewing.at + by)) } }
      : {},
  )
}

export function closeArtifacts(): void {
  set({ viewing: null })
}

const looking = new Set<string>()

export const picturesKey = (messageId: string | undefined, text: string): string => `${messageId ?? ''}|${text.trim()}`

export function findPictures(cwd: string, agentId: string, messageId: string | undefined, text: string): void {
  const key = picturesKey(messageId, text)
  if (key in get().pictures || looking.has(key) || !window.aries?.pictures) return
  looking.add(key)
  void window.aries.pictures
    .find(cwd, messageId ?? '', text)
    .then(async (list) => (list.length || !messageId ? list : await messagePictures(client, agentId, messageId)))
    .then((list) => set((s) => ({ pictures: trimCache({ ...s.pictures, [key]: list }, MAX_PICTURES_CACHE) })))
    .catch(() => set((s) => ({ pictures: trimCache({ ...s.pictures, [key]: [] }, MAX_PICTURES_CACHE) })))
    .finally(() => looking.delete(key))
}

const EVERY = 2000
const LATER = 5000
const QUIET = 6000
const BETWEEN = 30_000

interface Seen {
  stamp: string
  waitingSince?: number
  asked?: number
}

const seen = new Map<string, Seen>()

export const due = (changed: number, asked: number | undefined): boolean =>
  changed >= QUIET && (asked === undefined || asked >= BETWEEN)

let busy = false

async function follow(): Promise<void> {
  const { conn, agents } = useApp.getState()
  if (busy || conn.status !== 'open' || !window.aries?.followStamps) return
  const watched = Object.values(agents).filter(
    (a) => !a.archived && a.status === 'idle' && a.pending.length === 0 && a.sessionId,
  )
  for (const id of [...seen.keys()]) if (!watched.some((w) => w.id === id)) seen.delete(id)
  if (!watched.length) return
  busy = true
  try {
    const stamps = await window.aries.followStamps(
      watched.map((a) => ({ provider: a.provider, cwd: a.cwd, session: a.sessionId ?? '' })),
    )
    const now = Date.now()
    watched.forEach((a, i) => {
      const s = stamps[i]
      if (!s) return
      const stamp = `${s.size}:${s.modified}`
      const before = seen.get(a.id)
      const updated = Date.parse(a.updatedAt)
      if (!before) {
        seen.set(a.id, {
          stamp,
          waitingSince: Number.isFinite(updated) && s.modified > updated + LATER ? now - QUIET : undefined,
        })
      } else if (before.stamp !== stamp) {
        before.stamp = stamp
        before.waitingSince = now
      }
      const entry = seen.get(a.id)
      if (!entry || entry.waitingSince === undefined) return
      if (due(now - entry.waitingSince, entry.asked === undefined ? undefined : now - entry.asked)) {
        entry.waitingSince = undefined
        entry.asked = now
        client.request('refresh_agent_request', { agentId: a.id }).catch(() => {})
      }
    })
  } finally {
    busy = false
  }
}

let following: ReturnType<typeof setInterval> | null = null

export function startFollowing(): void {
  if (!isMainWindow) return
  following ??= setInterval(() => void follow(), EVERY)
}

useApp.subscribe((s, prev) => {
  if (s.agents === prev.agents) return
  if (Object.keys(get().artifacts).length === 0) return
  const id = openAgentId()
  if (!id) return
  const next = s.agents[id]
  const before = prev.agents[id]
  if (next && next.status === 'idle' && before && before.status !== 'idle') loadArtifacts()
})
