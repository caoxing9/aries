// What conversations made (`agent.artifacts.request`), as the NSH app
// keeps it (`store::Artifacts`): by conversation and scope, the scope and
// kind the page shows, the one picked for its card, and the files shown
// large. Their bytes are this Mac's (`window.sophon.artifacts`), or the
// host's, fetched as the explorer's files are, when it is another computer.

import { create } from 'zustand'
import { t } from '@/i18n'
import { client, notify, useApp } from '@/store/app'
import { addFiles } from '../conversation/store'
import { useHosts } from '../hosts/store'
import { fetchBytes } from '../terminal/files'

type Json = Record<string, unknown>

export const ARTIFACTS_PANEL = 'artifacts'

export interface Artifact {
  path: string
  name: string
  folder: string
  extension: string
  /** `image` | `page` | `video` | `document` */
  kind: string
  /** `written` or `named` */
  source: string
  size: number
  /** Unix milliseconds. */
  modified: number
  width?: number
  height?: number
}

/** The kinds a list can be narrowed to, in order, with their words. */
export const KINDS: [string, string][] = [
  ['image', 'Images'],
  ['page', 'Pages'],
  ['video', 'Videos'],
  ['document', 'Documents'],
]

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function artifactOf(v: unknown): Artifact | null {
  const o = v as Json | null
  const path = str(o?.path)
  if (!o || !path) return null
  return {
    path,
    name: str(o.name),
    folder: str(o.folder),
    extension: str(o.extension),
    kind: str(o.kind) || 'document',
    source: str(o.source),
    size: num(o.sizeBytes) ?? 0,
    modified: num(o.modifiedAt) ?? 0,
    width: num(o.width),
    height: num(o.height),
  }
}

interface ArtifactsState {
  /** By `agent\0scope`, as the host last said. */
  known: Record<string, Artifact[]>
  /** The whole project's, not only the conversation's. */
  project: boolean
  kind: string | null
  /** The one picked for the card; the newest picture otherwise. */
  picked: string | null
  /** The files shown large over the window, and which. */
  viewer: { list: Artifact[]; at: number } | null
}

export const useArtifacts = create<ArtifactsState>(() => ({ known: {}, project: false, kind: null, picked: null, viewer: null }))

const set = useArtifacts.setState
const get = useArtifacts.getState

export const knownKey = (agent: string, project: boolean): string => `${agent}\0${project ? 'project' : 'agent'}`

/** The open conversation: the one the page lists the files of. */
export function selectedAgent(): string | undefined {
  const view = useApp.getState().view
  return view.kind === 'workspace' ? view.agentId : undefined
}

/** Asks the host again what the open conversation (or its project) made. */
export async function loadArtifacts(): Promise<void> {
  const agent = selectedAgent()
  if (!agent) return
  const project = get().project
  try {
    const p = await client.request('agent.artifacts.request', { agentId: agent, scope: project ? 'project' : 'agent' }, 60_000)
    const raw = Array.isArray(p.artifacts) ? p.artifacts : []
    const list = raw.map(artifactOf).filter((a): a is Artifact => !!a)
    set((s) => ({ known: { ...s.known, [knownKey(agent, project)]: list } }))
  } catch {
    // An older host, or the conversation gone: nothing to list.
    set((s) => ({ known: { ...s.known, [knownKey(agent, project)]: s.known[knownKey(agent, project)] ?? [] } }))
  }
}

export function setArtifactsScope(project: boolean): void {
  set({ project })
  void loadArtifacts()
}

export function setArtifactsKind(kind: string | null): void {
  set({ kind })
}

export function pickArtifact(path: string | null): void {
  set({ picked: path })
}

/** Shows `list`'s files large, from the one at `path`. */
export function viewArtifacts(list: Artifact[], path: string): void {
  if (!list.length) return
  const found = list.findIndex((a) => a.path === path)
  const at = found < 0 ? 0 : found
  set({ picked: list[at].path, viewer: { list, at } })
}

/** The next file shown large (`by` 1) or the one before (-1), the page's pick following; at either end, nothing. */
export function stepArtifact(by: number): void {
  const viewer = get().viewer
  if (!viewer) return
  const to = viewer.at + by
  if (to < 0 || to >= viewer.list.length) return
  set({ picked: viewer.list[to].path, viewer: { list: viewer.list, at: to } })
}

export function closeViewer(): void {
  set({ viewer: null })
}

// ---------------------------------------------------------------------------
// This Mac's files

/** Whether the host in use is this Mac (one of its spaces): its files are on this disk. */
export function onThisMac(): boolean {
  const state = useHosts.getState().state
  if (!state || state.current === null) return true
  return state.spaces.some((s) => s.id === state.current)
}

export function useOnThisMac(): boolean {
  return useHosts((s) => !s.state || s.state.current === null || s.state.spaces.some((x) => x.id === s.state?.current))
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  html: 'text/html',
  htm: 'text/html',
}

export const mimeOf = (extension: string): string => MIME[extension.toLowerCase()] ?? 'application/octet-stream'

/** The bytes of `artifact`: this Mac's disk, or the host's through the service. */
export async function bytesOf(artifact: Artifact): Promise<Uint8Array> {
  if (onThisMac()) {
    const r = await window.sophon.artifacts.read(artifact.path)
    if (!r.ok) throw new Error(t(r.error))
    return r.data
  }
  const view = useApp.getState().view
  const cwd = view.kind === 'workspace' ? (useApp.getState().workspaces[view.workspaceId]?.directory ?? '') : ''
  return fetchBytes(cwd, artifact.path)
}

/** Blob URLs of files shown, by path and time: read once each. */
const urls = new Map<string, Promise<string>>()

export function blobUrlOf(artifact: Artifact): Promise<string> {
  const key = `${artifact.path}\0${artifact.modified}`
  let url = urls.get(key)
  if (!url) {
    url = bytesOf(artifact).then((bytes) => URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeOf(artifact.extension) })))
    url.catch(() => urls.delete(key))
    urls.set(key, url)
  }
  return url
}

export async function revealArtifact(path: string): Promise<void> {
  if (!onThisMac()) return notify(t('That file is on the other computer'))
  const r = await window.sophon.artifacts.reveal(path)
  if (!r.ok) notify(t(r.error), 'error')
}

export async function openArtifact(path: string): Promise<void> {
  if (!onThisMac()) return notify(t('That file is on the other computer'))
  const r = await window.sophon.artifacts.open(path)
  if (!r.ok) notify(t(r.error), 'error')
}

/** Puts the file in the open conversation's composer, as a file dropped there would be. */
export async function attachArtifact(artifact: Artifact): Promise<void> {
  const agent = selectedAgent()
  if (!agent) return
  try {
    const bytes = await bytesOf(artifact)
    const file = new File([bytes as BlobPart], artifact.name, { type: mimeOf(artifact.extension), lastModified: artifact.modified })
    await addFiles(agent, [file])
  } catch (error) {
    notify((error as Error).message, 'error')
  }
}

// ---------------------------------------------------------------------------
// Words for a list

/** A file's kind in a few letters: its extension, as T3 Code's badge. */
export const badge = (a: Artifact): string => a.extension.toUpperCase().slice(0, 4)

const pad = (n: number) => String(n).padStart(2, '0')

/** "Today", "Yesterday" or the date, for the day a file changed. */
export function dayOf(ms: number, now = Date.now()): string {
  const day = new Date(ms)
  const today = new Date(now)
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOf(today) - startOf(day)) / 86_400_000)
  if (days === 0) return t('Today')
  if (days === 1) return t('Yesterday')
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

export const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export const stamp = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${clock(ms)}`
}

export function sizeOf(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`
}
