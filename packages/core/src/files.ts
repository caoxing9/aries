type Json = Record<string, unknown>

export interface FileEntry {
  name: string
  path: string
  isDir: boolean
  size: number
}

export const HIDDEN_ENTRIES = new Set(['.DS_Store', 'Thumbs.db'])

export function entryOf(v: unknown): FileEntry | null {
  const e = v as Json
  if (typeof e?.name !== 'string' || typeof e.path !== 'string') return null
  return {
    name: e.name,
    path: e.path.replace(/^\.\//, ''),
    isDir: e.kind === 'directory',
    size: typeof e.size === 'number' ? e.size : 0,
  }
}

const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function directoryEntriesOf(raw: unknown): FileEntry[] {
  const entries = (Array.isArray(raw) ? raw : [])
    .map(entryOf)
    .filter((e): e is FileEntry => !!e && !HIDDEN_ENTRIES.has(e.name))
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || NAME_COLLATOR.compare(a.name, b.name))
  return entries
}
