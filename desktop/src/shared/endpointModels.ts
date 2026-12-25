export function modelListUrls(base: 'claude' | 'codex', endpoint: string): string[] {
  const url = endpoint.trim().replace(/\/+$/, '')
  if (!/^https?:\/\/[^/]/.test(url)) return []
  const out: string[] = []
  const add = (u: string) => {
    if (!out.includes(u)) out.push(u)
  }
  const roots = [url]
  const beside = url.replace(/\/(?:api\/)?anthropic$/, '')
  if (base === 'claude' && beside !== url) roots.push(beside)
  for (const root of roots) {
    if (base === 'codex' || /\/v\d+$/.test(root)) {
      add(`${root}/models`)
      add(`${root}/v1/models`)
    } else {
      add(`${root}/v1/models`)
      add(`${root}/models`)
    }
  }
  return out
}

export function modelIdsOf(body: unknown): string[] | null {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object'
      ? ((body as { data?: unknown; models?: unknown }).data ?? (body as { models?: unknown }).models)
      : null
  if (!Array.isArray(list)) return null
  const out: string[] = []
  for (const m of list) {
    const raw =
      typeof m === 'string'
        ? m
        : m && typeof m === 'object'
          ? ((m as { id?: unknown }).id ?? (m as { name?: unknown }).name)
          : null
    const id = typeof raw === 'string' ? raw.trim().replace(/^models\//, '') : ''
    if (id && !/\s/.test(id) && !out.includes(id)) out.push(id)
  }
  return out
}

export type EndpointModels = { ok: true; ids: string[] } | { ok: false; error: string }
