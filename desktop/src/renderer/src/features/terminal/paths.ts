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

export function dirOf(parentPath: unknown, fallback: string): string {
  if (typeof parentPath !== 'string') return fallback
  return parentPath === '' || parentPath === ROOT ? ROOT : parentPath.replace(/^\.\//, '')
}

export const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

export function ancestorsOf(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
}

export function relativeTo(path: string, directory: string, home?: string): string | null {
  let p = path.trim()
  if (!p) return null
  if (home && (p === '~' || p.startsWith('~/'))) p = home + p.slice(1)
  const root = directory.replace(/\/+$/, '')
  if (p.startsWith('/')) {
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

export function flatten(
  listings: Record<string, Entry[] | undefined>,
  expanded: ReadonlySet<string>,
  dir = ROOT,
  depth = 0,
): Row[] {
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

export function imageType(path: string): string | undefined {
  const name = nameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? IMAGES[name.slice(dot + 1).toLowerCase()] : undefined
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function nameProblem(name: string): string | null {
  if (!name.trim()) return 'Enter a name'
  if (name.includes('/')) return 'A name cannot contain “/”'
  if (name === '.' || name === '..') return 'That name is reserved'
  return null
}
