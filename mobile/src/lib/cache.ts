import { Directory, File, Paths } from 'expo-file-system'
import type { SessionState, Timeline } from '@aries/core/session'

const TIMELINES = 12
const ROWS = 120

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

export function clearCache(): void {
  try {
    const d = dir()
    if (d.exists) d.delete()
  } catch {}
}
