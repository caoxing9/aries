import { Directory, File, Paths } from 'expo-file-system'
import { scheduleIdle } from './idle'
import type { SessionState, Timeline } from '@aries/core/session'

const TIMELINES = 12
const ROWS = 120
const DEFER_FALLBACK_MS = 2_000

const dir = () => new Directory(Paths.cache, 'aries')

function nameOf(hostId: string): string {
  let h = 2166136261
  for (let i = 0; i < hostId.length; i++) h = Math.imul(h ^ hostId.charCodeAt(i), 16777619)
  return `h-${(h >>> 0).toString(36)}.json`
}

type Kept = Pick<SessionState, 'projects' | 'workspaces' | 'agents' | 'providers' | 'labelColors'> & {
  boards?: SessionState['boards']
  timelines: Record<string, Timeline>
}

export interface HydrateTouched {
  projects: boolean
  workspaces: boolean
  agents: boolean
  boards: boolean
  providers: boolean
  labelColors: boolean
}

export function mergeHydratedCache(
  cur: SessionState,
  cached: Partial<SessionState>,
  touched: HydrateTouched,
  touchedTimelines: ReadonlySet<string>,
): Partial<SessionState> | null {
  if (cur.loaded) return null
  const timelines: Record<string, Timeline> = { ...cur.timelines }
  let timelinesChanged = false
  for (const [id, t] of Object.entries(cached.timelines ?? {})) {
    if (touchedTimelines.has(id) || id in cur.timelines) continue
    timelines[id] = t
    timelinesChanged = true
  }
  const patch: Partial<SessionState> = {}
  if (!touched.projects && cached.projects !== undefined) patch.projects = cached.projects
  if (!touched.workspaces && cached.workspaces !== undefined) patch.workspaces = cached.workspaces
  if (!touched.agents && cached.agents !== undefined) patch.agents = cached.agents
  if (!touched.boards && cached.boards !== undefined) patch.boards = cached.boards
  if (!touched.providers && cached.providers !== undefined) patch.providers = cached.providers
  if (!touched.labelColors && cached.labelColors !== undefined) patch.labelColors = cached.labelColors
  if (timelinesChanged) patch.timelines = timelines
  return Object.keys(patch).length > 0 ? patch : null
}

let cacheGeneration = 0
let tempSeq = 0
const pendingWrites = new Map<string, () => void>()
const writeChains = new Map<string, Promise<void>>()
const queuedPayloads = new Map<string, { gen: number; json: string }>()

function safeDelete(file: File): void {
  try {
    if (file.exists) file.delete()
  } catch {}
}

function cancelPendingWrite(hostId: string): void {
  const cancel = pendingWrites.get(hostId)
  if (!cancel) return
  pendingWrites.delete(hostId)
  cancel()
}

export async function readCache(hostId: string): Promise<Partial<SessionState> | undefined> {
  const inflight = writeChains.get(hostId)
  if (inflight) await inflight
  try {
    const file = new File(dir(), nameOf(hostId))
    if (!file.exists) return undefined
    const raw = await file.text()
    const kept = JSON.parse(raw) as Kept
    return {
      ...kept,
      boards: kept.boards ?? {},
      timelines: Object.fromEntries(
        Object.entries(kept.timelines ?? {}).map(([id, t]) => [id, { ...t, loading: false, loadingOlder: false }]),
      ),
    }
  } catch {
    return undefined
  }
}

function serializeSnapshot(state: SessionState, recent: readonly string[]): string {
  const timelines: Record<string, Timeline> = {}
  for (const id of recent.slice(0, TIMELINES)) {
    const t = state.timelines[id]
    if (t?.items.length)
      timelines[id] = {
        items: t.items.slice(-ROWS),
        hasOlder: t.hasOlder || t.items.length > ROWS,
        ...(t.items.length <= ROWS && !t.gap
          ? { startCursor: t.startCursor, endCursor: t.endCursor, earlier: t.earlier }
          : {}),
        loading: false,
        loadingOlder: false,
      }
  }
  const kept: Kept = {
    projects: state.projects,
    workspaces: state.workspaces,
    agents: state.agents,
    boards: state.boards,
    providers: state.providers,
    labelColors: state.labelColors,
    timelines,
  }
  return JSON.stringify(kept)
}

async function writeAtomically(hostId: string, gen: number, json: string): Promise<void> {
  if (gen !== cacheGeneration) return
  let tmp: File | null = null
  let moved = false
  try {
    const d = dir()
    if (!d.exists) d.create({ intermediates: true })
    const base = nameOf(hostId)
    const target = new File(d, base)
    tmp = new File(d, `${base}.tmp-${++tempSeq}`)
    await tmp.write(json)
    if (gen !== cacheGeneration) {
      safeDelete(tmp)
      return
    }
    await tmp.move(target, { overwrite: true })
    moved = true
    if (gen !== cacheGeneration) safeDelete(target)
  } catch {
    if (tmp && !moved) safeDelete(tmp)
  }
}

function drainHostWrites(hostId: string, initialGen: number, initialJson: string): void {
  const run = (async () => {
    let gen = initialGen
    let json = initialJson
    while (true) {
      await writeAtomically(hostId, gen, json)
      const next = queuedPayloads.get(hostId)
      if (!next) break
      queuedPayloads.delete(hostId)
      if (next.gen !== cacheGeneration) break
      gen = next.gen
      json = next.json
    }
  })().finally(() => {
    if (writeChains.get(hostId) === run) writeChains.delete(hostId)
  })
  writeChains.set(hostId, run)
}

function writeSnapshotNow(hostId: string, state: SessionState, recent: readonly string[]): void {
  try {
    const gen = cacheGeneration
    const json = serializeSnapshot(state, recent)
    if (writeChains.has(hostId)) {
      queuedPayloads.set(hostId, { gen, json })
      return
    }
    drainHostWrites(hostId, gen, json)
  } catch {}
}

export function writeCache(
  hostId: string,
  state: SessionState,
  recent: string[],
  options: { immediate?: boolean } = {},
): void {
  cancelPendingWrite(hostId)
  const snapshotRecent = recent.slice(0, TIMELINES)
  if (options.immediate) {
    writeSnapshotNow(hostId, state, snapshotRecent)
    return
  }
  const cancel = scheduleIdle(() => {
    pendingWrites.delete(hostId)
    writeSnapshotNow(hostId, state, snapshotRecent)
  }, DEFER_FALLBACK_MS)
  pendingWrites.set(hostId, cancel)
}

export function clearCache(): void {
  cacheGeneration += 1
  queuedPayloads.clear()
  for (const hostId of [...pendingWrites.keys()]) cancelPendingWrite(hostId)
  try {
    const d = dir()
    if (d.exists) d.delete()
  } catch {}
}
