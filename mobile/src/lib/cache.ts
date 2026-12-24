// What the phone last saw of each computer, kept on it: shown at once on
// the next launch (or away from the computer), then brought up to date
// when the connection comes. The lists, and the last page of the
// conversations opened lately.

import { Directory, File, Paths } from 'expo-file-system'
import type { SessionState, Timeline } from '@aries/core/session'

/** How many conversations' last pages are kept, the latest opened. */
const TIMELINES = 12
/** Of each, the newest rows. */
const ROWS = 120

const dir = () => new Directory(Paths.cache, 'aries')

/** A short stable name for a host's file. */
function nameOf(hostId: string): string {
  let h = 2166136261
  for (let i = 0; i < hostId.length; i++) h = Math.imul(h ^ hostId.charCodeAt(i), 16777619)
  return `h-${(h >>> 0).toString(36)}.json`
}

type Kept = Pick<SessionState, 'projects' | 'workspaces' | 'agents' | 'providers' | 'labelColors'> & {
  boards?: SessionState['boards']
  timelines: Record<string, Timeline>
}

/** What was kept of `hostId`, if anything. */
export function readCache(hostId: string): Partial<SessionState> | undefined {
  try {
    const file = new File(dir(), nameOf(hostId))
    if (!file.exists) return undefined
    const kept = JSON.parse(file.textSync()) as Kept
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

/** Keeps `state` for `hostId`; `recent`, the conversations opened lately, newest first. */
export function writeCache(hostId: string, state: SessionState, recent: string[]): void {
  try {
    const d = dir()
    if (!d.exists) d.create({ intermediates: true })
    const timelines: Record<string, Timeline> = {}
    for (const id of recent.slice(0, TIMELINES)) {
      const t = state.timelines[id]
      if (t?.items.length)
        timelines[id] = {
          items: t.items.slice(-ROWS),
          hasOlder: t.hasOlder || t.items.length > ROWS,
          // Where they stand in the stream, so only what came since is asked for: known of all the rows, not of a part.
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
    const file = new File(d, nameOf(hostId))
    void file.write(JSON.stringify(kept)).catch(() => {})
  } catch {}
}

/** Forgets everything kept (Settings › Storage). */
export function clearCache(): void {
  try {
    const d = dir()
    if (d.exists) d.delete()
  } catch {}
}
