/**
 * Asking an API endpoint which models it serves: where its list is, for the
 * address a CLI is given, and the ids in what it answers.
 */

/**
 * The addresses to ask, likeliest first. Codex is given the versioned root
 * (`…/v1`), Claude Code the root that `/v1/…` is added to; an endpoint under
 * `/anthropic` often keeps its list at the root beside it.
 */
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

/** The model ids of a list as OpenAI and Anthropic answer it (`{data: [{id}]}`), or a bare array; `null`: not a list. */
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
    // Gemini's own list names them `models/<id>`.
    const id = typeof raw === 'string' ? raw.trim().replace(/^models\//, '') : ''
    if (id && !/\s/.test(id) && !out.includes(id)) out.push(id)
  }
  return out
}

export type EndpointModels = { ok: true; ids: string[] } | { ok: false; error: string }
