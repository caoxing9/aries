import { create } from 'zustand'
import { directoryEntriesOf } from '@aries/core/files'
import { client, failed, notify, onConnected, onServiceEvent, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { t, tf } from '@/i18n'
import { closePane, showPane, usePanes } from '../tabs/store'
import { Downloads, isFileFrame } from './frames'
import { previewType } from '../timeline/Preview'
import { ancestorsOf, dirOf, type Entry, imageType, isWithin, nameOf, parentOf, relativeTo, ROOT } from './paths'

type Json = Record<string, unknown>

export const FILES_PANEL = 'files'

export interface Listing {
  entries?: Entry[]
  loading: boolean
  error?: string
}

export interface OpenFile {
  path: string
  status: 'loading' | 'ready' | 'error'
  error?: string
  kind: 'text' | 'image' | 'pdf' | 'media' | 'binary'
  saved: string
  draft: string
  dirty: boolean
  modifiedAt: string
  revision?: string
  size: number
  saving: boolean
  conflict: boolean
  imageUrl?: string
  version: number
}

interface DraftBinding {
  read: () => string
  onSaved: (content: string) => boolean
}

const draftBindings = new Map<string, DraftBinding>()

export function registerDraftBinding(key: string, binding: DraftBinding): () => void {
  draftBindings.set(key, binding)
  return () => {
    if (draftBindings.get(key) === binding) draftBindings.delete(key)
  }
}

interface Files {
  listings: Record<string, Record<string, Listing>>
  expanded: Record<string, string[]>
  tabs: Record<string, string[]>
  selected: Record<string, string | undefined>
  files: Record<string, OpenFile>
}

export const useFiles = create<Files>(() => ({ listings: {}, expanded: {}, tabs: {}, selected: {}, files: {} }))

const set = useFiles.setState
const get = useFiles.getState

export const fileKey = (cwd: string, path: string): string => `${cwd}\u0000${path}`

export const isDirty = (f: OpenFile | undefined): boolean =>
  !!f && f.kind === 'text' && f.status === 'ready' && (f.dirty || f.draft !== f.saved)

function patchListing(cwd: string, dir: string, patch: Partial<Listing>): void {
  set((s) => {
    const mine = s.listings[cwd] ?? {}
    const current = mine[dir] ?? { loading: false }
    return { listings: { ...s.listings, [cwd]: { ...mine, [dir]: { ...current, ...patch } } } }
  })
}

export async function loadDir(cwd: string, dir: string): Promise<void> {
  const known = get().listings[cwd]?.[dir]
  patchListing(cwd, dir, { loading: true, error: known?.entries ? known.error : undefined })
  try {
    const p = await client.request('file_explorer_request', { cwd, path: dir, mode: 'list' })
    const raw = (p.directory as Json | undefined)?.entries
    const entries = directoryEntriesOf(raw)
    patchListing(cwd, dir, { entries, loading: false, error: undefined })
  } catch (error) {
    patchListing(cwd, dir, { loading: false, error: (error as Error).message })
  }
}

export function toggleDir(cwd: string, dir: string, open?: boolean): void {
  const expanded = get().expanded[cwd] ?? []
  const isOpen = expanded.includes(dir)
  const next = open ?? !isOpen
  if (next === isOpen) return
  set((s) => ({ expanded: { ...s.expanded, [cwd]: next ? [...expanded, dir] : expanded.filter((d) => d !== dir) } }))
  if (next && !get().listings[cwd]?.[dir]?.entries) void loadDir(cwd, dir)
}

export function select(cwd: string, path: string | undefined): void {
  set((s) => ({ selected: { ...s.selected, [cwd]: path } }))
}

export function revealInTree(cwd: string, path: string): void {
  for (const dir of ancestorsOf(path)) toggleDir(cwd, dir, true)
  select(cwd, path)
}

export async function refreshTree(cwd: string): Promise<void> {
  const dirs = Object.keys(get().listings[cwd] ?? {})
  const open = new Set([ROOT, ...(get().expanded[cwd] ?? [])])
  await Promise.all(dirs.filter((d) => open.has(d)).map((d) => loadDir(cwd, d)))
}

function patchFile(cwd: string, path: string, patch: Partial<OpenFile>): void {
  const key = fileKey(cwd, path)
  set((s) => (s.files[key] ? { files: { ...s.files, [key]: { ...s.files[key], ...patch } } } : {}))
}

const blank = (path: string): OpenFile => ({
  path,
  status: 'loading',
  kind: kindOf(path),
  saved: '',
  draft: '',
  dirty: false,
  modifiedAt: '',
  size: 0,
  saving: false,
  conflict: false,
  version: 0,
})

function kindOf(path: string): OpenFile['kind'] {
  if (imageType(path)) return 'image'
  const type = previewType(path)
  return type === 'application/pdf' ? 'pdf' : type ? 'media' : 'text'
}

async function readText(cwd: string, path: string): Promise<Json> {
  const p = await client.request('file_explorer_request', { cwd, path, mode: 'file', maxBytes: 2_000_000 })
  return (p.file as Json | undefined) ?? {}
}

function applyTextFile(cwd: string, path: string, f: Json): void {
  const key = fileKey(cwd, path)
  draftBindings.delete(key)
  const text = f.encoding === 'utf-8' && typeof f.content === 'string' ? f.content : null
  const current = get().files[key]
  patchFile(cwd, path, {
    status: 'ready',
    error: undefined,
    kind: text === null ? 'binary' : 'text',
    saved: text ?? '',
    draft: text ?? '',
    dirty: false,
    modifiedAt: typeof f.modifiedAt === 'string' ? f.modifiedAt : '',
    revision: typeof f.revision === 'string' ? f.revision : undefined,
    size: typeof f.size === 'number' ? f.size : 0,
    conflict: false,
    version: (current?.version ?? 0) + 1,
  })
}

async function readFile(cwd: string, path: string, { quiet = false } = {}): Promise<void> {
  const type = imageType(path) ?? previewType(path)
  if (!quiet) patchFile(cwd, path, { status: 'loading', error: undefined })
  try {
    if (type) {
      const bytes = await fetchBytes(cwd, path)
      const url = URL.createObjectURL(new Blob([bytes], { type }))
      const previous = get().files[fileKey(cwd, path)]?.imageUrl
      if (previous) URL.revokeObjectURL(previous)
      patchFile(cwd, path, { status: 'ready', kind: kindOf(path), imageUrl: url, size: bytes.length })
      return
    }
    const f = await readText(cwd, path)
    applyTextFile(cwd, path, f)
  } catch (error) {
    patchFile(cwd, path, { status: 'error', error: (error as Error).message })
  }
}

export function openFile(cwd: string, path: string): void {
  const key = fileKey(cwd, path)
  const fresh = !get().files[key]
  set((s) => {
    const tabs = s.tabs[cwd] ?? []
    return {
      tabs: { ...s.tabs, [cwd]: tabs.includes(path) ? tabs : [...tabs, path] },
      selected: { ...s.selected, [cwd]: path },
      files: fresh ? { ...s.files, [key]: blank(path) } : s.files,
    }
  })
  if (fresh) void readFile(cwd, path)
  showPane(cwd, { kind: 'file', path })
}

export function shownFile(cwd: string): string | undefined {
  const pane = usePanes.getState().shown[cwd]
  return pane?.kind === 'file' ? pane.path : undefined
}

export function closeFile(cwd: string, path: string): void {
  const key = fileKey(cwd, path)
  draftBindings.delete(key)
  staleFiles.delete(key)
  const url = get().files[key]?.imageUrl
  if (url) URL.revokeObjectURL(url)
  set((s) => {
    const rest = (s.tabs[cwd] ?? []).filter((p) => p !== path)
    const { [key]: _gone, ...files } = s.files
    return { tabs: { ...s.tabs, [cwd]: rest }, files }
  })
  if (shownFile(cwd) === path) closePane(cwd)
}

export function editFile(cwd: string, path: string, draft: string): void {
  const cur = get().files[fileKey(cwd, path)]
  if (!cur) return
  patchFile(cwd, path, { draft, dirty: draft !== cur.saved })
}

export function markFileDirty(cwd: string, path: string, dirty: boolean): void {
  const cur = get().files[fileKey(cwd, path)]
  if (!cur) return
  if (dirty) {
    if (cur.dirty) return
    patchFile(cwd, path, { dirty: true })
    return
  }
  if (!cur.dirty && cur.draft === cur.saved) return
  patchFile(cwd, path, cur.draft === cur.saved ? { dirty: false } : { dirty: false, draft: cur.saved })
}

export function reloadFile(cwd: string, path: string): Promise<void> {
  return readFile(cwd, path)
}

export async function saveFile(cwd: string, path: string, { overwrite = false } = {}): Promise<void> {
  const key = fileKey(cwd, path)
  const f = get().files[key]
  if (!f || f.kind !== 'text' || f.status !== 'ready' || f.saving) return
  const binding = draftBindings.get(key)
  const content = binding ? binding.read() : f.draft
  patchFile(cwd, path, { saving: true })
  try {
    let stamp = { modifiedAt: f.modifiedAt, revision: f.revision }
    if (overwrite) {
      const now = await readText(cwd, path)
      stamp = {
        modifiedAt: typeof now.modifiedAt === 'string' ? now.modifiedAt : '',
        revision: typeof now.revision === 'string' ? now.revision : undefined,
      }
    }
    const p = await client.request('fs.file.write.request', {
      cwd,
      path,
      content,
      expectedModifiedAt: stamp.modifiedAt,
      ...(stamp.revision ? { expectedRevision: stamp.revision } : {}),
    })
    const result = (p.result as Json | undefined) ?? {}
    if (result.status === 'written') {
      const stillDirty = binding ? binding.onSaved(content) : false
      patchFile(cwd, path, {
        saving: false,
        conflict: false,
        saved: content,
        draft: content,
        dirty: stillDirty,
        modifiedAt: typeof result.modifiedAt === 'string' ? result.modifiedAt : stamp.modifiedAt,
        revision: typeof result.revision === 'string' ? result.revision : stamp.revision,
        size: new TextEncoder().encode(content).length,
      })
    } else if (result.status === 'conflict') {
      patchFile(cwd, path, { saving: false, conflict: true })
    } else {
      throw new Error(typeof result.error === 'string' ? result.error : 'Save failed')
    }
  } catch (error) {
    patchFile(cwd, path, { saving: false })
    failed(tf('Could not save “{}”', nameOf(path)))(error)
  }
}

export function saveShownFile(cwd: string): boolean {
  const path = shownFile(cwd)
  if (!path || !isDirty(get().files[fileKey(cwd, path)])) return false
  void saveFile(cwd, path)
  return true
}

export type FileOp =
  | { op: 'create-file' | 'create-dir'; dir: string; name: string }
  | { op: 'rename'; path: string; name: string }
  | { op: 'duplicate' | 'delete'; path: string }

export async function fileOp(cwd: string, action: FileOp): Promise<boolean> {
  try {
    switch (action.op) {
      case 'create-file':
      case 'create-dir': {
        await client.request('fs.entry.create.request', {
          cwd,
          parentPath: action.dir,
          name: action.name,
          kind: action.op === 'create-dir' ? 'directory' : 'file',
        })
        const path = action.dir === ROOT ? action.name : `${action.dir}/${action.name}`
        if (action.dir !== ROOT) toggleDir(cwd, action.dir, true)
        await loadDir(cwd, action.dir)
        if (action.op === 'create-file') openFile(cwd, path)
        else select(cwd, path)
        return true
      }
      case 'rename': {
        const p = await client.request('fs.entry.rename.request', { cwd, path: action.path, name: action.name })
        const dir = dirOf(p.parentPath, parentOf(action.path))
        const moved = dir === ROOT ? action.name : `${dir}/${action.name}`
        retarget(cwd, action.path, moved)
        await loadDir(cwd, dir)
        select(cwd, moved)
        return true
      }
      case 'duplicate': {
        const p = await client.request('fs.entry.duplicate.request', { cwd, path: action.path })
        await loadDir(cwd, dirOf(p.parentPath, parentOf(action.path)))
        if (typeof p.path === 'string') select(cwd, p.path)
        return true
      }
      case 'delete': {
        const p = await client.request('fs.entry.delete.request', { cwd, path: action.path })
        for (const open of get().tabs[cwd] ?? []) if (isWithin(open, action.path)) closeFile(cwd, open)
        set((s) => ({
          expanded: { ...s.expanded, [cwd]: (s.expanded[cwd] ?? []).filter((d) => !isWithin(d, action.path)) },
        }))
        await loadDir(cwd, dirOf(p.parentPath, parentOf(action.path)))
        return true
      }
    }
  } catch (error) {
    const what = {
      'create-file': 'create the file',
      'create-dir': 'create the folder',
      rename: 'rename',
      duplicate: 'duplicate',
      delete: 'delete',
    }
    failed(tf('Could not {}', t(what[action.op])))(error)
    return false
  }
}

function retarget(cwd: string, from: string, to: string): void {
  const move = (p: string) => (isWithin(p, from) ? to + p.slice(from.length) : p)
  set((s) => {
    const files = { ...s.files }
    for (const p of s.tabs[cwd] ?? []) {
      if (!isWithin(p, from)) continue
      const oldKey = fileKey(cwd, p)
      const movedPath = move(p)
      const newKey = fileKey(cwd, movedPath)
      const f = files[oldKey]
      const draft = draftBindings.get(oldKey)?.read() ?? f?.draft ?? ''
      draftBindings.delete(oldKey)
      if (staleFiles.delete(oldKey)) staleFiles.add(newKey)
      delete files[oldKey]
      if (f) files[newKey] = { ...f, path: movedPath, draft }
    }
    return {
      files,
      tabs: { ...s.tabs, [cwd]: (s.tabs[cwd] ?? []).map(move) },
      expanded: { ...s.expanded, [cwd]: (s.expanded[cwd] ?? []).map(move) },
    }
  })
  const shown = shownFile(cwd)
  if (shown && isWithin(shown, from)) showPane(cwd, { kind: 'file', path: move(shown) })
}

const downloads = new Downloads()

export function fetchBytes(cwd: string, path: string): Promise<Uint8Array<ArrayBuffer>> {
  const requestId = crypto.randomUUID()
  const done = downloads.expect(requestId)
  if (client.state.status !== 'open') downloads.fail(requestId, new Error(t('Not connected to the service')))
  else client.send('file_explorer_request', { cwd, path, mode: 'file', acceptBinary: true, requestId })
  return done
}

client.onBinary((bytes) => {
  if (isFileFrame(bytes)) downloads.take(bytes)
})

onServiceEvent('rpc_error', (p) => {
  if (typeof p.requestId === 'string' && downloads.has(p.requestId)) {
    downloads.fail(p.requestId, new Error(typeof p.error === 'string' ? p.error : 'The file could not be read'))
  }
})

export async function downloadFile(cwd: string, path: string): Promise<void> {
  try {
    const bytes = await fetchBytes(cwd, path)
    const saved = await window.aries.saveDownload(nameOf(path), bytes)
    if (saved) notify(tf('Downloaded “{}”', nameOf(path)))
  } catch (error) {
    notify(tf('Could not download “{}”: {}', nameOf(path), (error as Error).message), 'error')
  }
}

export function revealFile(cwd: string, path: string): void {
  void window.aries.revealPath(`${cwd.replace(/\/+$/, '')}/${path}`)
}

export function openPathFromConversation(path: string): void {
  const { view, workspaces } = useApp.getState()
  const workspace = view.kind === 'workspace' ? workspaces[view.workspaceId] : undefined
  if (!workspace) return
  const home = /^\/Users\/[^/]+/.exec(workspace.directory)?.[0]
  const rel = relativeTo(path, workspace.directory, home)
  if (!rel) {
    if (path.startsWith('/')) void window.aries.revealPath(path)
    else notify(t('That file is outside this workspace'))
    return
  }
  const cwd = workspace.directory
  if (!get().listings[cwd]?.[ROOT]) void loadDir(cwd, ROOT)
  revealInTree(cwd, rel)
  openFile(cwd, rel)
}

const timers = new Map<string, ReturnType<typeof setTimeout>>()
const staleTrees = new Set<string>()
const staleFiles = new Set<string>()

const workspaceDirOf = (s: ReturnType<typeof useApp.getState>): string | undefined =>
  s.view.kind === 'workspace' ? s.workspaces[s.view.workspaceId]?.directory : undefined

function activeWorkspaceDir(): string | undefined {
  return workspaceDirOf(useApp.getState())
}

function flushStaleForActiveWorkspace(): void {
  const cwd = activeWorkspaceDir()
  if (!cwd) return
  if (isFilesPanelVisible(cwd) && staleTrees.delete(cwd)) void refreshTree(cwd)
  const visible = visibleFilePath(cwd)
  if (visible) {
    const key = fileKey(cwd, visible)
    if (staleFiles.delete(key)) {
      const f = get().files[key]
      if (f && f.status === 'ready' && f.kind === 'text' && !isDirty(f)) void refreshFile(cwd, visible)
    }
  }
}

function isFilesPanelVisible(cwd: string): boolean {
  if (typeof document !== 'undefined' && document.hidden) return false
  const l = useLayout.getState()
  return l.explorerOpen && l.explorerTab === FILES_PANEL && activeWorkspaceDir() === cwd
}

function visibleFilePath(cwd: string): string | undefined {
  if (typeof document !== 'undefined' && document.hidden) return undefined
  if (activeWorkspaceDir() !== cwd) return undefined
  return shownFile(cwd)
}

export function refreshSoon(cwd: string): void {
  const hasListing = !!get().listings[cwd]
  const hasTabs = (get().tabs[cwd]?.length ?? 0) > 0
  if (!hasListing && !hasTabs) return
  clearTimeout(timers.get(cwd))
  timers.set(
    cwd,
    setTimeout(() => {
      timers.delete(cwd)
      if (hasListing) {
        if (isFilesPanelVisible(cwd)) {
          staleTrees.delete(cwd)
          void refreshTree(cwd)
        } else {
          staleTrees.add(cwd)
        }
      }
      const openPaths = get().tabs[cwd] ?? []
      if (!openPaths.length) return
      const visible = visibleFilePath(cwd)
      for (const path of openPaths) {
        const key = fileKey(cwd, path)
        const f = get().files[key]
        if (!f || f.status !== 'ready' || f.kind !== 'text' || isDirty(f)) continue
        if (path === visible) {
          staleFiles.delete(key)
          void refreshFile(cwd, path)
        } else {
          staleFiles.add(key)
        }
      }
    }, 400),
  )
}

export async function refreshFile(cwd: string, path: string): Promise<void> {
  try {
    const f = await readText(cwd, path)
    const current = get().files[fileKey(cwd, path)]
    if (!current || isDirty(current) || f.modifiedAt === current.modifiedAt) return
    applyTextFile(cwd, path, f)
  } catch {}
}

usePanes.subscribe((s, prev) => {
  if (s.shown === prev.shown) return
  const cwd = activeWorkspaceDir()
  if (!cwd) return
  const visible = visibleFilePath(cwd)
  if (!visible) return
  const key = fileKey(cwd, visible)
  if (!staleFiles.delete(key)) return
  const f = get().files[key]
  if (f && f.status === 'ready' && f.kind === 'text' && !isDirty(f)) void refreshFile(cwd, visible)
})

useLayout.subscribe((l, prev) => {
  if (l.explorerOpen === prev.explorerOpen && l.explorerTab === prev.explorerTab) return
  if (!l.explorerOpen || l.explorerTab !== FILES_PANEL) return
  const cwd = activeWorkspaceDir()
  if (cwd && isFilesPanelVisible(cwd) && staleTrees.delete(cwd)) void refreshTree(cwd)
})

useApp.subscribe((s, prev) => {
  if (s.view === prev.view && s.workspaces === prev.workspaces) return
  const next = workspaceDirOf(s)
  if (next && next !== workspaceDirOf(prev)) flushStaleForActiveWorkspace()
})

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return
    flushStaleForActiveWorkspace()
  })
}

onServiceEvent('agent_stream', (p) => {
  const event = (p.event as Json | undefined) ?? {}
  const item = event.item as Json | undefined
  const changed =
    event.type === 'turn_completed' ||
    event.type === 'turn_failed' ||
    event.type === 'turn_canceled' ||
    (event.type === 'timeline' && item?.type === 'tool_call' && item.status === 'completed')
  if (!changed || typeof p.agentId !== 'string') return
  const { agents, workspaces } = useApp.getState()
  const workspaceId = agents[p.agentId]?.workspaceId
  const cwd = workspaceId ? workspaces[workspaceId]?.directory : undefined
  if (cwd) refreshSoon(cwd)
})

onConnected(() => {
  downloads.failAll(new Error(t('The connection to the service closed')))
  for (const cwd of Object.keys(get().listings)) refreshSoon(cwd)
})
