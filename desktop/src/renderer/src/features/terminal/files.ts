// A workspace's files as the service lists and reads them: the tree's
// folders as they are opened, the files opened as tabs with what is typed
// and not saved, saving refused when the file changed on disk meanwhile,
// and a file's bytes for a download or an image (binary frames).

import { create } from 'zustand'
import { client, failed, notify, onConnected, onServiceEvent, useApp } from '@/store/app'
import { t, tf } from '@/i18n'
import { closePane, showPane, usePanes } from '../tabs/store'
import { Downloads, isFileFrame } from './frames'
import { previewType } from '../timeline/Preview'
import { ancestorsOf, dirOf, type Entry, imageType, isWithin, nameOf, parentOf, relativeTo, ROOT } from './paths'

type Json = Record<string, unknown>

export const FILES_PANEL = 'files'

/** Left out of the tree: Finder's own files (the rest are listed, `.git` too). */
const HIDDEN = new Set(['.DS_Store', 'Thumbs.db'])

export interface Listing {
  entries?: Entry[]
  loading: boolean
  error?: string
}

export interface OpenFile {
  path: string
  status: 'loading' | 'ready' | 'error'
  error?: string
  /** `text` opens in the editor; an `image`, a `pdf` or `media` is shown as what it is; anything else can be downloaded. */
  kind: 'text' | 'image' | 'pdf' | 'media' | 'binary'
  /** The text as it is on disk, as last read or saved. */
  saved: string
  /** The text in the editor. */
  draft: string
  modifiedAt: string
  revision?: string
  size: number
  saving: boolean
  /** The last save was refused: the file changed on disk since it was read. */
  conflict: boolean
  imageUrl?: string
  /** Counts each read from disk: the editor takes the text again when it changes. */
  version: number
}

interface Files {
  /** By workspace directory, then folder path. */
  listings: Record<string, Record<string, Listing>>
  expanded: Record<string, string[]>
  /** The open files' paths, by workspace directory. */
  tabs: Record<string, string[]>
  /** The tree row picked last. */
  selected: Record<string, string | undefined>
  /** By `fileKey(cwd, path)`. */
  files: Record<string, OpenFile>
}

export const useFiles = create<Files>(() => ({ listings: {}, expanded: {}, tabs: {}, selected: {}, files: {} }))

const set = useFiles.setState
const get = useFiles.getState

export const fileKey = (cwd: string, path: string): string => `${cwd}\u0000${path}`

export const isDirty = (f: OpenFile | undefined): boolean =>
  !!f && f.kind === 'text' && f.status === 'ready' && f.draft !== f.saved

// ---------------------------------------------------------------------------
// The tree

function patchListing(cwd: string, dir: string, patch: Partial<Listing>): void {
  set((s) => {
    const mine = s.listings[cwd] ?? {}
    const current = mine[dir] ?? { loading: false }
    return { listings: { ...s.listings, [cwd]: { ...mine, [dir]: { ...current, ...patch } } } }
  })
}

function entryOf(v: unknown): Entry | null {
  const e = v as Json
  if (typeof e?.name !== 'string' || typeof e.path !== 'string') return null
  return {
    name: e.name,
    path: e.path.replace(/^\.\//, ''),
    isDir: e.kind === 'directory',
    size: typeof e.size === 'number' ? e.size : 0,
  }
}

export async function loadDir(cwd: string, dir: string): Promise<void> {
  const known = get().listings[cwd]?.[dir]
  patchListing(cwd, dir, { loading: true, error: known?.entries ? known.error : undefined })
  try {
    const p = await client.request('file_explorer_request', { cwd, path: dir, mode: 'list' })
    const raw = (p.directory as Json | undefined)?.entries
    const entries = (Array.isArray(raw) ? raw : []).map(entryOf).filter((e): e is Entry => !!e && !HIDDEN.has(e.name))
    // Folders first, then by name as Finder sorts them (`file2` before `file10`).
    entries.sort(
      (a, b) =>
        Number(b.isDir) - Number(a.isDir) ||
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    )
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

export function collapseAll(cwd: string): void {
  set((s) => ({ expanded: { ...s.expanded, [cwd]: [] } }))
}

export function select(cwd: string, path: string | undefined): void {
  set((s) => ({ selected: { ...s.selected, [cwd]: path } }))
}

/** Opens the folders down to `path` and picks its row. */
export function revealInTree(cwd: string, path: string): void {
  for (const dir of ancestorsOf(path)) toggleDir(cwd, dir, true)
  select(cwd, path)
}

/** Every folder shown, read again: something may have changed them. */
export async function refreshTree(cwd: string): Promise<void> {
  const dirs = Object.keys(get().listings[cwd] ?? {})
  const open = new Set([ROOT, ...(get().expanded[cwd] ?? [])])
  await Promise.all(dirs.filter((d) => open.has(d)).map((d) => loadDir(cwd, d)))
}

// ---------------------------------------------------------------------------
// Open files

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
  modifiedAt: '',
  size: 0,
  saving: false,
  conflict: false,
  version: 0,
})

/** How a file is shown, by its extension. */
function kindOf(path: string): OpenFile['kind'] {
  if (imageType(path)) return 'image'
  const type = previewType(path)
  return type === 'application/pdf' ? 'pdf' : type ? 'media' : 'text'
}

async function readText(cwd: string, path: string): Promise<Json> {
  const p = await client.request('file_explorer_request', { cwd, path, mode: 'file', maxBytes: 2_000_000 })
  return (p.file as Json | undefined) ?? {}
}

/** Reads the file from disk into its tab; `quiet` leaves it as it is while reading. */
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
    const text = f.encoding === 'utf-8' && typeof f.content === 'string' ? f.content : null
    const current = get().files[fileKey(cwd, path)]
    patchFile(cwd, path, {
      status: 'ready',
      error: undefined,
      kind: text === null ? 'binary' : 'text',
      saved: text ?? '',
      draft: text ?? '',
      modifiedAt: typeof f.modifiedAt === 'string' ? f.modifiedAt : '',
      revision: typeof f.revision === 'string' ? f.revision : undefined,
      size: typeof f.size === 'number' ? f.size : 0,
      conflict: false,
      version: (current?.version ?? 0) + 1,
    })
  } catch (error) {
    patchFile(cwd, path, { status: 'error', error: (error as Error).message })
  }
}

/** Opens a file as a tab of the workspace (a tab of its own the first time), shown in place of the conversation. */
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

/** The file shown in place of the conversation, if one is. */
export function shownFile(cwd: string): string | undefined {
  const pane = usePanes.getState().shown[cwd]
  return pane?.kind === 'file' ? pane.path : undefined
}

/** Closes a tab, unsaved changes and all (the caller asks first). */
export function closeFile(cwd: string, path: string): void {
  const key = fileKey(cwd, path)
  const url = get().files[key]?.imageUrl
  if (url) URL.revokeObjectURL(url)
  set((s) => {
    const rest = (s.tabs[cwd] ?? []).filter((p) => p !== path)
    const { [key]: _gone, ...files } = s.files
    return { tabs: { ...s.tabs, [cwd]: rest }, files }
  })
  // The one shown: back to the conversation.
  if (shownFile(cwd) === path) closePane(cwd)
}

export function editFile(cwd: string, path: string, draft: string): void {
  patchFile(cwd, path, { draft })
}

/** Throws away what was typed and reads the file again. */
export function reloadFile(cwd: string, path: string): Promise<void> {
  return readFile(cwd, path)
}

/**
 * Writes the editor's text, if the file is still as it was read; `overwrite`
 * writes it whatever happened on disk meanwhile.
 */
export async function saveFile(cwd: string, path: string, { overwrite = false } = {}): Promise<void> {
  const f = get().files[fileKey(cwd, path)]
  if (!f || f.kind !== 'text' || f.status !== 'ready' || f.saving) return
  const content = f.draft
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
      patchFile(cwd, path, {
        saving: false,
        conflict: false,
        saved: content,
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

/** ⌘S anywhere while an edited file shows: saves it. False when there is none. */
export function saveShownFile(cwd: string): boolean {
  const path = shownFile(cwd)
  if (!path || !isDirty(get().files[fileKey(cwd, path)])) return false
  void saveFile(cwd, path)
  return true
}

// ---------------------------------------------------------------------------
// Creating, renaming, duplicating, deleting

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

/** A renamed file or folder: its open tabs and open folders follow it. */
function retarget(cwd: string, from: string, to: string): void {
  const move = (p: string) => (isWithin(p, from) ? to + p.slice(from.length) : p)
  set((s) => {
    const files = { ...s.files }
    for (const p of s.tabs[cwd] ?? []) {
      if (!isWithin(p, from)) continue
      const f = files[fileKey(cwd, p)]
      delete files[fileKey(cwd, p)]
      if (f) files[fileKey(cwd, move(p))] = { ...f, path: move(p) }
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

// ---------------------------------------------------------------------------
// Bytes: downloads and images

const downloads = new Downloads()

/** The file's bytes, sent as binary frames under the request's id (up to 64 MB). */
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

// A download the service refused is answered with an error, not frames.
onServiceEvent('rpc_error', (p) => {
  if (typeof p.requestId === 'string' && downloads.has(p.requestId)) {
    downloads.fail(p.requestId, new Error(typeof p.error === 'string' ? p.error : 'The file could not be read'))
  }
})

/** Saves a copy of a workspace file on this Mac, where the user picks. */
export async function downloadFile(cwd: string, path: string): Promise<void> {
  try {
    const bytes = await fetchBytes(cwd, path)
    const saved = await window.aries.saveDownload(nameOf(path), bytes)
    if (saved) notify(tf('Downloaded “{}”', nameOf(path)))
  } catch (error) {
    notify(tf('Could not download “{}”: {}', nameOf(path), (error as Error).message), 'error')
  }
}

/** Shows a workspace file or folder in the Finder (File Explorer on Windows), picked in the folder it is in. */
export function revealFile(cwd: string, path: string): void {
  void window.aries.revealPath(`${cwd.replace(/\/+$/, '')}/${path}`)
}

// ---------------------------------------------------------------------------
// From the conversation

/** Opens a file an agent read or wrote (its path as the agent gave it), in the open workspace. */
export function openPathFromConversation(path: string): void {
  const { view, workspaces } = useApp.getState()
  const workspace = view.kind === 'workspace' ? workspaces[view.workspaceId] : undefined
  if (!workspace) return
  const home = /^\/Users\/[^/]+/.exec(workspace.directory)?.[0]
  const rel = relativeTo(path, workspace.directory, home)
  if (!rel) {
    // Outside the workspace: the Finder can still show it.
    if (path.startsWith('/')) void window.aries.revealPath(path)
    else notify(t('That file is outside this workspace'))
    return
  }
  const cwd = workspace.directory
  if (!get().listings[cwd]?.[ROOT]) void loadDir(cwd, ROOT)
  revealInTree(cwd, rel)
  openFile(cwd, rel)
}

// ---------------------------------------------------------------------------
// Kept up to date

const timers = new Map<string, ReturnType<typeof setTimeout>>()

/** The tree and the open files read again, once things settle. */
function refreshSoon(cwd: string): void {
  if (!get().listings[cwd]) return
  clearTimeout(timers.get(cwd))
  timers.set(
    cwd,
    setTimeout(() => {
      timers.delete(cwd)
      void refreshTree(cwd)
      // Open files not being edited follow the disk.
      for (const path of get().tabs[cwd] ?? []) {
        const f = get().files[fileKey(cwd, path)]
        if (f && f.status === 'ready' && f.kind === 'text' && !isDirty(f)) void refreshFile(cwd, path)
      }
    }, 400),
  )
}

/** Reads a clean file again; the editor changes only when the disk did. */
async function refreshFile(cwd: string, path: string): Promise<void> {
  try {
    const f = await readText(cwd, path)
    const current = get().files[fileKey(cwd, path)]
    if (!current || isDirty(current) || f.modifiedAt === current.modifiedAt) return
    await readFile(cwd, path, { quiet: true })
  } catch {}
}

// An agent's tool that may have changed files, or its turn ending: its workspace's tree is read again.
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
