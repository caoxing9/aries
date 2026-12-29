type Json = unknown

const PATH_KEYS = [
  'cwd',
  'path',
  'paths',
  'directory',
  'dir',
  'rootPath',
  'root',
  'roots',
  'filePath',
  'workspaceDirectory',
  'projectRootPath',
  'target',
]

const PATH_KEY_SET = new Set(PATH_KEYS)

const PATH_HINT =
  /"(?:cwd|path|paths|directory|dir|rootPath|root|roots|filePath|workspaceDirectory|projectRootPath|target)"|\\u/

const SCOPE_HINT =
  /"(?:cwd|path|paths|directory|dir|rootPath|root|roots|filePath|workspaceDirectory|projectRootPath|target|project\.list\.response|fetch_workspaces_response|fetch_agents_response)"|\\u/

const isObject = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v)

function normal(folder: string): string {
  const f = folder.trim()
  return f.length > 1 ? f.replace(/\/+$/, '') : f
}

export function inside(path: string, folder: string): boolean {
  let p = path.trim()
  const f = normal(folder)
  if (!f || p.split('/').some((c) => c === '..')) return false
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p === f || f === '/' || (p.startsWith(f) && p.slice(f.length).startsWith('/'))
}

function paths(v: Json, out: string[], depth: number): void {
  if (depth > 12) return
  if (Array.isArray(v)) {
    for (const x of v) paths(x, out, depth + 1)
  } else if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (PATH_KEY_SET.has(k)) {
        if (typeof x === 'string') out.push(x)
        else if (Array.isArray(x)) out.push(...x.filter((s): s is string => typeof s === 'string'))
      }
      paths(x, out, depth + 1)
    }
  }
}

function allowed(path: string, folder: string): boolean {
  const p = path.trim()
  if (!p) return true
  if (p.startsWith('/')) return inside(p, folder)
  return !p.startsWith('~') && !p.split('/').some((c) => c === '..')
}

export function refuse(text: string, folder: string): string | null {
  if (!PATH_HINT.test(text)) return null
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
  return JSON.stringify({ type: 'session', message: { type: 'rpc_error', payload: { error } } })
}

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

export function scope(text: string, folder: string): string | null {
  if (!SCOPE_HINT.test(text)) return text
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
  if (named.some((p) => p.startsWith('/') && !inside(p, folder))) return null
  return text
}
