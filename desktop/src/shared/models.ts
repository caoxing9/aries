// The models each agent offers, read from what the agent itself keeps on
// the computer, not from the service's built-in list (which an older
// service lacks new models in):
//
// - Claude Code: its catalog cache, `<config>/cache/model-catalog/*-cc.json`,
//   the list `/model` shows, its `main` section first.
// - Codex: the catalog its `config.toml` names (`model_catalog_json`), else
//   its own cache, `<home>/models_cache.json`: the models shown
//   (`visibility: list`) in their order.
//
// A provider switcher (cc-switch) or a hand-written config names models
// where the agent reads them (Claude Code's `settings.json` `env`, Codex's
// `config.toml` `model`): those come first, they are what it runs on now.

type Json = Record<string, unknown>

export interface LocalModel {
  id: string
  name: string
  /** In the picker's first section (Claude Code's `main`; every Codex one). */
  main: boolean
  /** [id, label] of its reasoning levels. */
  thinking: [string, string][]
  /** The catalog's line on a level, by id, where it has one. */
  thinkingNotes?: Record<string, string>
  defaultThinking?: string
  /** The speeds it takes beyond the standard one (Codex's Fast, Ultrafast): [id, label, the catalog's line]. */
  speeds?: [string, string, string][]
}

const str = (v: unknown, key: string): string | undefined => {
  const x = (v as Json | null | undefined)?.[key]
  return typeof x === 'string' ? x : undefined
}
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Claude Code's catalog cache: its models in order. */
export function parseClaude(text: string): LocalModel[] | null {
  const models = (((parse(text) as Json | null)?.catalog as Json | undefined)?.config as Json | undefined)?.models
  if (!Array.isArray(models)) return null
  const list = models.flatMap((m): LocalModel[] => {
    const id = str(m, 'id')
    const name = str(m, 'name')
    if (!id || !name) return []
    const options = ((m as Json).thinking as Json | undefined)?.effort_options
    const opts = Array.isArray(options) ? options : []
    const thinking = opts.flatMap((o): [string, string][] => {
      const oid = str(o, 'id')
      const label = str(o, 'name')
      return oid && label ? [[oid, label]] : []
    })
    // The option Claude Code recommends is its default.
    const recommended = opts.find((o) => str((o as Json).badge, 'message') === 'Recommended')
    return [{ id, name, main: str(m, 'section') === 'main', thinking, defaultThinking: str(recommended, 'id') }]
  })
  return list.length ? list : null
}

/** Codex's own names for the reasoning levels it knows: `xhigh` is a level of its own, below `max`. */
const LEVELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

/** A reasoning level's label where the catalog gives none: its known name, else the id capitalized. */
const title = (id: string): string => LEVELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1)

/** A Codex catalog: the models it shows, by priority. */
export function parseCodex(text: string): LocalModel[] | null {
  const models = (parse(text) as Json | null)?.models
  if (!Array.isArray(models)) return null
  const shown = models
    .filter((m) => {
      const v = str(m, 'visibility')
      return v === undefined || v === 'list'
    })
    .flatMap((m): [number, LocalModel][] => {
      const id = str(m, 'slug')
      if (!id) return []
      const levels = (m as Json).supported_reasoning_levels
      const thinkingNotes: Record<string, string> = {}
      const thinking = (Array.isArray(levels) ? levels : []).flatMap((l): [string, string][] => {
        const effort = str(l, 'effort')
        if (!effort) return []
        const note = str(l, 'description')
        if (note) thinkingNotes[effort] = note
        return [[effort, title(effort)]]
      })
      const tiers = (m as Json).service_tiers
      const speeds = (Array.isArray(tiers) ? tiers : []).flatMap((t): [string, string, string][] => {
        const tid = str(t, 'id')
        return tid ? [[tid, str(t, 'name') ?? tid, str(t, 'description') ?? '']] : []
      })
      const priority =
        typeof (m as Json).priority === 'number' ? ((m as Json).priority as number) : Number.MAX_SAFE_INTEGER
      return [
        [
          priority,
          {
            id,
            name: str(m, 'display_name') ?? id,
            main: true,
            thinking,
            ...(Object.keys(thinkingNotes).length ? { thinkingNotes } : {}),
            defaultThinking: str(m, 'default_reasoning_level'),
            ...(speeds.length ? { speeds } : {}),
          },
        ],
      ]
    })
  shown.sort((a, b) => a[0] - b[0])
  const list = shown.map(([, m]) => m)
  return list.length ? list : null
}

/** The Codex version that fetched a catalog (its cache's `client_version`). */
export function codexCatalogClient(text: string): string | null {
  return str(parse(text), 'client_version')?.trim() || null
}

/** The catalog file Codex reads: `model_catalog_json` of its `config.toml`, else its own cache. */
export function codexCatalogPath(configToml: string, home: string, userHome: string): string {
  let named: string | undefined
  for (const raw of configToml.split('\n')) {
    const m = /^model_catalog_json\s*=\s*(.+)$/.exec(raw.trim())
    if (m) {
      named = m[1].trim().replace(/^["']|["']$/g, '')
      break
    }
  }
  if (!named) return `${home}/models_cache.json`
  if (named.startsWith('/')) return named
  if (named.startsWith('~/')) return `${userHome}/${named.slice(2)}`
  return `${home}/${named}`
}

/** The models Claude Code's `settings.json` names in its `env`, and whether it names another endpoint. */
export function claudeConfigured(settingsJson: string): [LocalModel[], boolean] {
  const env = ((parse(settingsJson) as Json | null)?.env ?? {}) as Json
  const at = (key: string) => (typeof env[key] === 'string' ? (env[key] as string).trim() : '') || undefined
  const list: LocalModel[] = []
  for (const key of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
  ]) {
    const id = at(key)
    if (id && !list.some((m) => m.id === id)) list.push({ id, name: id, main: true, thinking: [] })
  }
  return [list, !!at('ANTHROPIC_BASE_URL')]
}

/** The model Codex's `config.toml` starts on (its top-level `model`). */
export function codexConfigured(configToml: string): LocalModel | null {
  const top = (key: string): string | undefined => {
    for (const raw of configToml.split('\n')) {
      const line = raw.trim()
      if (line.startsWith('[')) return undefined
      const m = new RegExp(`^${key}\\s*=\\s*(.*)$`).exec(line)
      if (!m) continue
      const value = m[1]
        .split('#')[0]
        .trim()
        .replace(/^["']|["']$/g, '')
      return value || undefined
    }
    return undefined
  }
  const id = top('model')
  if (!id) return null
  return {
    id,
    name: id,
    main: true,
    thinking: ['low', 'medium', 'high'].map((l): [string, string] => [l, title(l)]),
    defaultThinking: top('model_reasoning_effort'),
  }
}

/** `configured` first, then the catalog's others (not first-section ones when on another endpoint). */
export function withConfigured(
  configured: LocalModel[],
  catalog: LocalModel[] | null,
  anotherEndpoint: boolean,
): LocalModel[] | null {
  const rest = [...(catalog ?? [])]
  const list: LocalModel[] = []
  for (const model of configured) {
    const i = rest.findIndex((m) => m.id === model.id)
    if (i >= 0) list.push({ ...rest.splice(i, 1)[0], main: true })
    else list.push(model)
  }
  if (!list.length) return rest.length ? rest : null
  return [...list, ...rest.map((m) => ({ ...m, main: m.main && !anotherEndpoint }))]
}
