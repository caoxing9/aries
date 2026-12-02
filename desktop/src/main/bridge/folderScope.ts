// A paired device kept to one folder of this Mac.
// The bridge stands between the device and the service and reads every
// frame, so for a device with a folder it refuses the requests that name a
// path outside it (`refuse`: an `rpc_error` the device shows), and leaves
// out of the service's frames what lies outside it (`scope`).
//
// It keeps the device's view and requests to the folder; it is no sandbox
// for the agents.

type Json = unknown

/** The keys that hold a path, in requests and in the service's frames. */
const PATH_KEYS = [
  'cwd',
  'path',
  'paths',
  'directory',
  'dir',
  'rootPath',
  'root',
  'filePath',
  'workspaceDirectory',
  'projectRootPath',
  'target',
]

const isObject = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `folder` without its trailing slash (`/` stays itself). */
function normal(folder: string): string {
  const f = folder.trim()
  return f.length > 1 ? f.replace(/\/+$/, '') : f
}

/** Whether `path` (absolute) is `folder` or in it, with no `..` to climb out. */
export function inside(path: string, folder: string): boolean {
  let p = path.trim()
  const f = normal(folder)
  if (!f || p.split('/').some((c) => c === '..')) return false
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p === f || f === '/' || (p.startsWith(f) && p.slice(f.length).startsWith('/'))
}

/** The path values of `v` (the keys of `PATH_KEYS`, at any depth). */
function paths(v: Json, out: string[], depth: number): void {
  if (depth > 12) return
  if (Array.isArray(v)) {
    for (const x of v) paths(x, out, depth + 1)
  } else if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (PATH_KEYS.includes(k)) {
        if (typeof x === 'string') out.push(x)
        else if (Array.isArray(x)) out.push(...x.filter((s): s is string => typeof s === 'string'))
      }
      paths(x, out, depth + 1)
    }
  }
}

/** A path named in a request: an absolute one inside, or a relative one that does not climb out. */
function allowed(path: string, folder: string): boolean {
  const p = path.trim()
  if (!p) return true
  if (p.startsWith('/')) return inside(p, folder)
  return !p.startsWith('~') && !p.split('/').some((c) => c === '..')
}

/** The answer to a device's request that names a path outside `folder`; `null`: it passes. */
export function refuse(text: string, folder: string): string | null {
  let v: Json
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const session = isObject(v) && v.type === 'session'
  const message = session && isObject(v) && v.message !== undefined ? v.message : v
  const named: string[] = []
  paths(message, named, 0)
  if (!named.some((p) => !allowed(p, folder))) return null
  const error = `This device can only use ${normal(folder)}`
  if (session) {
    const id = isObject(message) && message.requestId !== undefined ? message.requestId : null
    return JSON.stringify({ type: 'session', message: { type: 'rpc_error', payload: { requestId: id, error } } })
  }
  // One of Aries's own requests (`aries_…`): no answer to wait on.
  return JSON.stringify({ type: 'session', message: { type: 'rpc_error', payload: { error } } })
}

/** The lists of the service's answers and what keeps an item in them. */
// A project's folder is `projectRootPath` in today's service (`rootPath`
// in older ones): looking for `rootPath` alone would keep no project at all.
const LISTS: [string, string, string[]][] = [
  ['project.list.response', 'projects', ['rootPath', 'projectRootPath']],
  ['fetch_workspaces_response', 'entries', ['workspaceDirectory', 'projectRootPath']],
  ['fetch_agents_response', 'entries', ['cwd']],
]

function itemPath(item: Json, keys: string[]): string | null {
  for (const k of keys) {
    const direct = isObject(item) ? item[k] : undefined
    const nested = isObject(item) && isObject(item.agent) ? item.agent[k] : undefined
    const found = direct !== undefined ? direct : nested
    if (typeof found === 'string') return found
  }
  return null
}

/**
 * A service frame for a device kept to `folder`: the lists without what
 * lies outside it, any other frame about something outside it dropped
 * (`null`). A frame naming no path passes as it is.
 */
export function scope(text: string, folder: string): string | null {
  let v: Json
  try {
    v = JSON.parse(text)
  } catch {
    return text
  }
  const message = isObject(v) ? v.message : undefined
  const kind = isObject(message) && typeof message.type === 'string' ? message.type : ''
  const list = LISTS.find(([k]) => k === kind)
  if (list) {
    const payload = isObject(message) ? message.payload : undefined
    const items = isObject(payload) ? payload[list[1]] : undefined
    if (Array.isArray(items) && isObject(payload)) {
      payload[list[1]] = items.filter((item) => {
        const p = itemPath(item, list[2])
        return p !== null && inside(p, folder)
      })
    }
    return JSON.stringify(v)
  }
  const named: string[] = []
  paths(message !== undefined ? message : v, named, 0)
  // Absolute paths only: a relative one is to a place already checked.
  if (named.some((p) => p.startsWith('/') && !inside(p, folder))) return null
  return text
}
