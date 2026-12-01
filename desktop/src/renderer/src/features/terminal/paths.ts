// Paths as the service's file requests take them: relative to the
// workspace, `.` for the workspace itself, `dir/name` below it.

export interface Entry {
  name: string
  path: string
  isDir: boolean
  size: number
}

export const ROOT = '.'

export function parentOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? ROOT : path.slice(0, i)
}

export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The service's `parentPath`: `""` for the workspace itself. */
export function dirOf(parentPath: unknown, fallback: string): string {
  if (typeof parentPath !== 'string') return fallback
  return parentPath === '' || parentPath === ROOT ? ROOT : parentPath.replace(/^\.\//, '')
}

/** `path` itself and every path under it. */
export const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

/** The folders that hold `path`, outermost first (not the workspace). */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
}

/**
 * A path an agent wrote (absolute, `~`, or relative to its folder) as the
 * workspace's own; `null` when it is outside the workspace.
 */
export function relativeTo(path: string, directory: string, home?: string): string | null {
  let p = path.trim()
  if (!p) return null
  if (home && (p === '~' || p.startsWith('~/'))) p = home + p.slice(1)
  const root = directory.replace(/\/+$/, '')
  if (p.startsWith('/')) {
    // macOS's `/var`, `/tmp` and `/etc` are `/private/…` once resolved: either names the folder.
    const roots = [root]
    if (/^\/(var|tmp|etc)\//.test(root)) roots.push(`/private${root}`)
    if (root.startsWith('/private/')) roots.push(root.slice('/private'.length))
    const under = roots.find((r) => p.startsWith(`${r}/`))
    if (!under) return null
    p = p.slice(under.length + 1)
  }
  const parts: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!parts.length) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.length ? parts.join('/') : null
}

export interface Row {
  entry: Entry
  depth: number
  expanded: boolean
}

/** The tree as the rows it shows: each open folder's entries under it. */
export function flatten(listings: Record<string, Entry[] | undefined>, expanded: ReadonlySet<string>, dir = ROOT, depth = 0): Row[] {
  const rows: Row[] = []
  for (const entry of listings[dir] ?? []) {
    const open = entry.isDir && expanded.has(entry.path)
    rows.push({ entry, depth, expanded: open })
    if (open) rows.push(...flatten(listings, expanded, entry.path, depth + 1))
  }
  return rows
}

const IMAGES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
}

/** The image type a file is shown as, by its extension. */
export function imageType(path: string): string | undefined {
  const name = nameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? IMAGES[name.slice(dot + 1).toLowerCase()] : undefined
}

const PREVIEWS: Record<string, string> = {
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  flac: 'audio/flac',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
}

/** A PDF, a video or a sound, shown as what it is (the NSH app's `preview::kind_of`); images are `imageType`'s. */
export function previewType(path: string): string | undefined {
  const name = nameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? PREVIEWS[name.slice(dot + 1).toLowerCase()] : undefined
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** A name the service will take for a new entry (one segment). */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return 'Enter a name'
  if (name.includes('/')) return 'A name cannot contain “/”'
  if (name === '.' || name === '..') return 'That name is reserved'
  return null
}
