// The Agents settings' rules: which agent an entry extends, whether it is on,
// whether Aries added it, its colour; another account's id and folder and
// its config patch; an endpoint's patch; the models a provider offers and
// their order; versions.

import type { Provider } from '@aries/core/model'
import type { LocalModel } from '../../../../shared/models'

type Json = Record<string, unknown>

export const ARIES_MARK = 'Added by Aries'
/** Providers the service has built in: their entries are never removed. */
export const BUILTIN = ['claude', 'codex', 'antigravity', 'grok', 'dsh', 'copilot', 'opencode', 'pi', 'omp']
/** Families whose own model ids are `provider/model`. */
const SLASHED_FAMILIES = ['opencode', 'pi', 'omp']
const SUBSCRIPTION_PREFIXES = [
  'claude',
  'codex',
  'copilot',
  'devin',
  'grok',
  'cursor',
  'gemini',
  'antigravity',
  'qoder',
]

const o = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const s = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export const entryOf = (config: Json | null, id: string): Json | undefined => {
  const e = o(o(config).providers)[id]
  return e && typeof e === 'object' ? (e as Json) : undefined
}

/** The built-in provider an entry extends (itself when built in). */
export const familyOf = (config: Json | null, id: string): string => s(entryOf(config, id)?.extends) ?? id

/** Whether the provider is on: the config's word, else the snapshot's. */
export function enabledOf(config: Json | null, p: Provider): boolean {
  const on = entryOf(config, p.id)?.enabled
  return typeof on === 'boolean' ? on : p.enabled
}

/** An instance Aries added: Aries may remove it. */
export function createdByAries(config: Json | null, id: string): boolean {
  const e = entryOf(config, id)
  return !BUILTIN.includes(id) && !!e && e.extends !== undefined && e.description === ARIES_MARK
}

/** Claude Code on the user's own account: it must run natively. */
export function nativeClaude(id: string, config: Json | null): boolean {
  if (id === 'claude') return true
  const e = entryOf(config, id)
  return !!e && e.extends === 'claude' && o(e.env).ANTHROPIC_BASE_URL === undefined
}

/** Whether some of its models come through a gateway: a `provider/model` id, or "via magpie". */
export function throughGateway(p: Provider, family: string): boolean {
  const slashes = !SLASHED_FAMILIES.includes(family)
  return p.models.some((m) => (slashes && m.id.includes('/')) || m.description.toLowerCase().includes('via magpie'))
}

/** The colours an agent can be marked with: `#rrggbb` and its name. */
export const AGENT_ACCENTS: [string, string][] = [
  ['#2563eb', 'Blue'],
  ['#0d9488', 'Teal'],
  ['#16a34a', 'Green'],
  ['#d97706', 'Amber'],
  ['#dc2626', 'Red'],
  ['#db2777', 'Pink'],
  ['#7c3aed', 'Violet'],
  ['#475569', 'Slate'],
]

export function accentOf(config: Json | null, id: string): string | null {
  const hex = s(entryOf(config, id)?.accentColor)
  return hex && /^#[0-9a-f]{6}$/i.test(hex) ? hex : null
}

export const enablePatch = (id: string, on: boolean): Json => ({ providers: { [id]: { enabled: on } } })
export const accentPatch = (id: string, color: string | null): Json => ({ providers: { [id]: { accentColor: color } } })
export const removePatch = (id: string): Json => ({ removeProviders: [id] })
export const labelPatch = (id: string, label: string): Json => ({ providers: { [id]: { label: label.trim() } } })

export function defaultModelOf(config: Json | null, id: string): { model: string | null; thinking: string | null } {
  const e = entryOf(config, id)
  const model = s(e?.defaultModel)?.trim() || null
  const thinking = model ? s(e?.defaultThinking)?.trim() || null : null
  return { model, thinking }
}

export const defaultModelPatch = (id: string, model: string | null, thinking: string | null = null): Json => ({
  providers: { [id]: { defaultModel: model, defaultThinking: model ? thinking : null } },
})

export function allowAutoRouteOf(config: Json | null, id: string): boolean {
  const v = entryOf(config, id)?.allowAutoRoute
  return typeof v === 'boolean' ? v : true
}

export const allowAutoRoutePatch = (id: string, allow: boolean): Json => ({
  providers: { [id]: { allowAutoRoute: allow } },
})

export function orchestrationNoteOf(config: Json | null, id: string): string {
  return s(entryOf(config, id)?.orchestrationNote)?.trim() ?? ''
}

export const orchestrationNotePatch = (id: string, note: string): Json => ({
  providers: { [id]: { orchestrationNote: note.trim() || null } },
})

export interface OrchestrationTarget {
  provider: string
  model?: string
}

export function orchestrationTargetOf(
  config: Json | null,
  key: 'reviewDefault' | 'sideChatDefault',
): OrchestrationTarget | null {
  const raw = o(o(config).orchestration)[key]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const provider = s((raw as Json).provider)?.trim()
  if (!provider) return null
  const model = s((raw as Json).model)?.trim() || undefined
  return model ? { provider, model } : { provider }
}

export function orchestrationTargetPatch(
  key: 'reviewDefault' | 'sideChatDefault',
  choice: OrchestrationTarget | null,
): Json {
  return {
    orchestration: {
      [key]: choice ? { provider: choice.provider, model: choice.model ?? null } : null,
    },
  }
}

// ---------------------------------------------------------------------------
// Adding

export type Base = 'claude' | 'codex' | 'antigravity' | 'grok' | 'gemini'

export const BASE_LABEL: Record<Base, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  gemini: 'Gemini CLI',
}

/** The variable that points the CLI at its own config folder. */
export const HOME_VAR: Record<Base, string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  antigravity: 'GEMINI_HOME',
  grok: 'GROK_HOME',
  gemini: 'GEMINI_CLI_HOME',
}

export function defaultDir(base: Base, slug: string): string {
  switch (base) {
    case 'claude':
      return `~/.claude-${slug}`
    case 'codex':
      return `~/.codex-${slug}`
    case 'antigravity':
      return `~/.aries/providers/antigravity/${slug}`
    case 'grok':
      return `~/.grok-${slug}`
    case 'gemini':
      return `~/.aries/providers/gemini/${slug}`
  }
}

/** The name of the account already on `dir`: adding it again would be the same account twice. */
export function sameFolder(config: Json | null, base: Base, dir: string): string | null {
  const want = dir.replace(/\/+$/, '')
  for (const [id, e] of Object.entries(o(o(config).providers))) {
    const entry = o(e)
    if (entry.extends === base && s(o(entry.env)[HOME_VAR[base]])?.replace(/\/+$/, '') === want)
      return s(entry.label) ?? id
  }
  return null
}

/** How an Antigravity account signs in. */
export type AgyAuth = 'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'
export const AGY_AUTHS: AgyAuth[] = ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform']
export const agyBrowser = (a: AgyAuth): boolean => a === 'oauth-personal' || a === 'oauth-business'

export function agyProblem(auth: AgyAuth, key: string, project: string): string | null {
  if (auth === 'gemini-api-key' && !key.trim()) return 'Paste the API key'
  if (auth === 'oauth-business' && !project.trim()) return 'Gemini Enterprise needs its Google Cloud project'
  if (auth === 'agent-platform' && !key.trim() && !project.trim()) return 'Give an API key or a Google Cloud project'
  return null
}

export function agyPatch(
  id: string,
  label: string,
  dir: string,
  auth: AgyAuth,
  key: string,
  project: string,
  location: string,
): Json {
  const env: Json = { GEMINI_HOME: dir }
  if (auth === 'gemini-api-key' && key.trim()) env.GEMINI_API_KEY = key.trim()
  if (auth === 'agent-platform' && key.trim()) env.GOOGLE_API_KEY = key.trim()
  const provider: Json = { extends: 'antigravity', label: label.trim(), description: ARIES_MARK, env, authMethod: auth }
  if (project.trim() && (auth === 'oauth-business' || auth === 'agent-platform'))
    provider.gcp = { project: project.trim(), location: location.trim() || 'us-central1' }
  return { providers: { [id]: provider } }
}

/** A provider id from a name: lowercase letters, digits and hyphens, a letter first, and not one taken. */
export function newId(name: string, fallback: string, taken: string[]): string {
  let slug = ''
  for (const c of name.trim().toLowerCase()) {
    if (/[a-z0-9]/.test(c)) slug += c
    else if (slug && !slug.endsWith('-')) slug += '-'
  }
  slug = slug.replace(/-+$/, '').slice(0, 32).replace(/-+$/, '')
  if (!/^[a-z]/.test(slug)) slug = slug ? `${fallback}-${slug}` : fallback
  const free = (id: string) => !BUILTIN.includes(id) && !taken.includes(id)
  if (free(slug)) return slug
  for (let n = 2; ; n++) if (free(`${slug}-${n}`)) return `${slug}-${n}`
}

/** `~/x` on the host whose home is `home`; a full path as is; `null` when it cannot be made absolute. */
export function absoluteDir(dir: string, home: string | null): string | null {
  const d = dir.trim()
  if (d.startsWith('/')) return d.replace(/\/+$/, '') || null
  if (!d.startsWith('~/')) return null
  const rest = d.slice(2).replace(/\/+$/, '')
  const h = home?.replace(/\/+$/, '')
  return rest && h ? `${h}/${rest}` : null
}

/** The new account's id and suggested folder, not colliding with any provider or folder in use. */
export function accountIdAndDir(
  base: Base,
  name: string,
  taken: string[],
  config: Json | null,
  home: string | null,
): [string, string] {
  const id = newId(name, base, taken)
  const used = Object.values(o(o(config).providers))
    .map((e) =>
      s(o(o(e).env)[HOME_VAR[base]])
        ?.trim()
        .replace(/\/+$/, ''),
    )
    .filter((d): d is string => !!d)
  const dirTaken = (candidate: string) => {
    const norm = candidate.replace(/\/+$/, '')
    const abs = absoluteDir(norm, home)
    return used.some((u) => u === norm || u === abs)
  }
  if (!(base === 'antigravity' && id === 'default')) {
    const dir = defaultDir(base, id)
    if (!dirTaken(dir)) return [id, dir]
  }
  for (let n = 2; n < 1000; n++) {
    const dir = defaultDir(base, `${id}-${n}`)
    if (!dirTaken(dir)) return [id, dir]
  }
  return [id, defaultDir(base, id)]
}

export const accountPatch = (id: string, base: Base, label: string, dir: string): Json => ({
  providers: { [id]: { extends: base, label: label.trim(), description: ARIES_MARK, env: { [HOME_VAR[base]]: dir } } },
})

export const shellQuote = (v: string): string => (/^[A-Za-z0-9/._\-~+]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`)

/** The command that signs the account in, run on the host. */
export function loginCommand(base: Base, dir: string): string {
  const d = shellQuote(dir)
  switch (base) {
    case 'claude':
      return `CLAUDE_CONFIG_DIR=${d} claude auth login`
    case 'codex':
      return `mkdir -p ${d} && CODEX_HOME=${d} codex login`
    case 'antigravity': {
      const app = `${d}/antigravity-acp`
      return (
        `mkdir -p ${app} && printf '%s' '{"auth":{"type":"oauth-personal"}}' > ${app}/settings.json && ` +
        `env -u GEMINI_API_KEY -u GOOGLE_API_KEY -u GOOGLE_APPLICATION_CREDENTIALS -u GOOGLE_CLOUD_PROJECT ` +
        `-u DISPLAY -u WAYLAND_DISPLAY GEMINI_HOME=${d} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 ` +
        `AGY_ACP_FORCE_FILE_STORAGE=1 AGY_CLI_DISABLE_AUTO_UPDATE=true SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' ` +
        `agy acp --gemini-dir ${d} --app-data-dir antigravity-acp --login`
      )
    }
    case 'grok':
      return `GROK_HOME=${d} grok login`
    case 'gemini':
      return `mkdir -p ${d} && GEMINI_CLI_HOME=${d} gemini`
  }
}

/** An endpoint that takes an API key, as Paseo documents them. */
export interface Preset {
  id: string
  label: string
  base: Base
  baseUrl: string
  models: [string, string][]
  extraEnv: [string, string][]
  /** The endpoint serves Claude Code's own web search. */
  webSearch?: boolean
}

export const PRESETS: Preset[] = [
  // As DeepSeek documents Claude Code on its endpoint: the 1M window, Flash
  // for the small and the subagents' model, its web search served natively.
  {
    id: 'deepseek',
    label: 'DeepSeek',
    base: 'claude',
    baseUrl: 'https://api.deepseek.com/anthropic',
    models: [
      ['deepseek-flash[1m]', 'DeepSeek Flash'],
      ['deepseek-v4-pro[1m]', 'DeepSeek V4 Pro'],
    ],
    extraEnv: [
      ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'deepseek-v4-pro[1m]'],
      ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'deepseek-flash[1m]'],
      ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'deepseek-flash'],
      ['CLAUDE_CODE_SUBAGENT_MODEL', 'deepseek-flash'],
      ['CLAUDE_CODE_EFFORT_LEVEL', 'max'],
      ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', '786432'],
    ],
    webSearch: true,
  },
  {
    id: 'zai',
    label: 'Z.AI (GLM)',
    base: 'claude',
    baseUrl: 'https://api.z.ai/api/anthropic',
    models: [
      ['glm-5-turbo', 'GLM 5 Turbo'],
      ['glm-5.1', 'GLM 5.1'],
      ['glm-4.5-air', 'GLM 4.5 Air'],
    ],
    extraEnv: [['API_TIMEOUT_MS', '3000000']],
  },
  {
    id: 'qwen',
    label: 'Qwen (Alibaba)',
    base: 'claude',
    baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic',
    models: [
      ['qwen3.5-plus', 'Qwen 3.5 Plus'],
      ['qwen3-coder-next', 'Qwen 3 Coder Next'],
      ['kimi-k2.5', 'Kimi K2.5'],
    ],
    extraEnv: [],
  },
]

export interface KeyInstance {
  label: string
  base: Base
  baseUrl: string
  key: string
  models: [string, string][]
  extraEnv: [string, string][]
  claudeDir: string | null
  /** The endpoint serves Claude Code's own web search: it is left on. */
  webSearch?: boolean
}

/** Model ids typed as a list: commas, spaces or lines between them. */
export function parseModels(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const id of text.split(/[\s,]+/).filter(Boolean)) if (!out.some(([m]) => m === id)) out.push([id, id])
  return out
}

/** The list with `id` put in, or taken out when it is there. */
export function toggleModel(text: string, id: string): string {
  const ids = parseModels(text).map(([m]) => m)
  return (ids.includes(id) ? ids.filter((m) => m !== id) : [...ids, id]).join(', ')
}

const plainModel = (id: string): string => id.replace(/\[1m\]$/, '')

/**
 * A preset given other models than its own (a proxy lists them under its own
 * ids): its own entry for an id it knows, and none of the settings that name
 * a model the list does not have.
 */
export function presetWithModels(p: Preset, ids: [string, string][]): Pick<KeyInstance, 'models' | 'extraEnv'> {
  if (!ids.length) return { models: p.models, extraEnv: p.extraEnv }
  const models = ids.map(
    ([id]): [string, string] => p.models.find(([m]) => plainModel(m) === plainModel(id)) ?? [id, id],
  )
  const has = (id: string) => models.some(([m]) => plainModel(m) === plainModel(id))
  return { models, extraEnv: p.extraEnv.filter(([name, value]) => !name.endsWith('_MODEL') || has(value)) }
}

export function keyInstanceProblem(k: KeyInstance): string | null {
  if (!k.label.trim()) return 'Give it a name'
  if (!(k.baseUrl.startsWith('https://') || k.baseUrl.startsWith('http://')))
    return 'The endpoint is a URL starting with https://'
  if (!k.key.trim()) return 'Paste the API key'
  if (!k.models.length) return 'List at least one model'
  if (k.base === 'claude' && !k.claudeDir) return "Aries does not know that computer's home folder yet"
  return null
}

export function keyInstancePatch(id: string, k: KeyInstance): Json {
  const env: Json = {}
  if (k.base === 'claude') {
    env.ANTHROPIC_BASE_URL = k.baseUrl.trim()
    env.ANTHROPIC_AUTH_TOKEN = k.key.trim()
    if (k.claudeDir) env.CLAUDE_CONFIG_DIR = k.claudeDir
  } else if (k.base === 'codex') {
    env.OPENAI_BASE_URL = k.baseUrl.trim()
    env.OPENAI_API_KEY = k.key.trim()
  }
  for (const [name, value] of k.extraEnv) env[name] = value
  const models = k.models.map(([mid, label], i) => (i === 0 ? { id: mid, label, isDefault: true } : { id: mid, label }))
  const provider: Json = { extends: k.base, label: k.label.trim(), description: ARIES_MARK, env, models }
  if (k.base === 'claude' && !k.webSearch) provider.disallowedTools = ['WebSearch']
  return { providers: { [id]: provider } }
}

// DeepSeek Harness: its endpoint and key, as the variables its CLI reads.

export const DSH_BASE_URL = 'https://api.deepseek.com'

/** The endpoint set for it (empty: DeepSeek's own) and whether a key is. */
export function dshEndpointOf(config: Json | null, id: string): { baseUrl: string; hasKey: boolean } {
  const env = o(entryOf(config, id)?.env)
  return { baseUrl: s(env.DEEPSEEK_BASE_URL)?.trim() ?? '', hasKey: !!s(env.DEEPSEEK_API_KEY)?.trim() }
}

export function dshEndpointProblem(baseUrl: string, key: string, hasKey: boolean): string | null {
  const url = baseUrl.trim()
  if (url && !(url.startsWith('https://') || url.startsWith('http://')))
    return 'The endpoint is a URL starting with https://'
  if (!key.trim() && !hasKey) return 'Paste the API key'
  return null
}

/** Sets the endpoint (none: DeepSeek's own) and, when one is typed, the key. */
export function dshEndpointPatch(id: string, baseUrl: string, key: string): Json {
  const env: Json = { DEEPSEEK_BASE_URL: baseUrl.trim().replace(/\/+$/, '') || null }
  if (key.trim()) env.DEEPSEEK_API_KEY = key.trim()
  return { providers: { [id]: { env } } }
}

/** The host's home, from Claude Code's config folder (`/Users/me/.claude`). */
export function homeFromConfigDir(dir: string): string | null {
  const d = dir.replace(/\/+$/, '')
  if (!d.endsWith('/.claude')) return null
  const home = d.slice(0, -'/.claude'.length)
  return home || null
}

// ---------------------------------------------------------------------------
// Models

/** Not allowed: a Claude model through a subscription. */
export function forbiddenModel(id: string, label: string): boolean {
  const slash = id.indexOf('/')
  if (slash < 0) return false
  const prefix = id.slice(0, slash)
  if (!SUBSCRIPTION_PREFIXES.includes(prefix)) return false
  const claude = (v: string) => {
    const l = v.toLowerCase()
    return l.includes('claude') || l.split(/[^a-z0-9]/).some((w) => ['opus', 'sonnet', 'haiku', 'fable'].includes(w))
  }
  return prefix === 'claude' || claude(id.slice(slash + 1)) || claude(label)
}

export interface OfferedModel {
  id: string
  name: string
  levels: [string, string][]
  defaultLevel?: string
}

/**
 * The models a provider offers, as the model picker offers them:
 * the agent's own list when it keeps one on this Mac (`local`), with
 * its levels, then the service's extras (not its bare aliases); else the service's.
 * Claude Code's own models only, never a Claude model through a subscription.
 */
export function offeredModels(p: Provider, local?: LocalModel[] | null): OfferedModel[] {
  const service = (m: Provider['models'][number]): OfferedModel => ({
    id: m.id,
    name: m.label,
    levels: m.thinking.map((t) => [t.id, t.label] as [string, string]),
    defaultLevel: m.defaultThinking,
  })
  let list: OfferedModel[]
  if (local) {
    list = local.map((m) => {
      const known = p.models.find((x) => x.id === m.id)
      return {
        id: m.id,
        name: m.name,
        levels: m.thinking.length ? m.thinking : known ? service(known).levels : [],
        defaultLevel: m.defaultThinking ?? known?.defaultThinking,
      }
    })
    for (const m of p.models)
      if (!['opus', 'sonnet', 'haiku', 'fable', 'default'].includes(m.id) && !list.some((o) => o.id === m.id))
        list.push(service(m))
  } else list = p.models.map(service)
  return list.filter((m) => (p.id !== 'claude' || !m.id.includes('/')) && !forbiddenModel(m.id, m.name))
}

/** Favorites first (when grouped), then the order set, then as they came. */
export function sortProviderModels<T>(
  items: T[],
  idOf: (t: T) => string,
  isFavorite: (id: string) => boolean,
  order: string[],
  groupFavorites: boolean,
): T[] {
  const rank = (id: string) => {
    const i = order.indexOf(id)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const fa = groupFavorites && isFavorite(idOf(a.item)) ? 0 : 1
      const fb = groupFavorites && isFavorite(idOf(b.item)) ? 0 : 1
      return fa - fb || rank(idOf(a.item)) - rank(idOf(b.item)) || a.i - b.i
    })
    .map((x) => x.item)
}

/** For Settings' list: favorites, then shown, then hidden, each in the order set. */
export function groupProviderModels<T>(
  items: T[],
  idOf: (t: T) => string,
  isFavorite: (id: string) => boolean,
  isHidden: (id: string) => boolean,
  order: string[],
): T[] {
  const rank = (id: string) => {
    const i = order.indexOf(id)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  const group = (id: string) => (isFavorite(id) ? 0 : !isHidden(id) ? 1 : 2)
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => group(idOf(a.item)) - group(idOf(b.item)) || rank(idOf(a.item)) - rank(idOf(b.item)) || a.i - b.i)
    .map((x) => x.item)
}

// ---------------------------------------------------------------------------
// Versions

/** The version alone, out of what a CLI says (`2.1.321 (Claude Code)`, `codex-cli 0.163.0`, `1.5.25,4542227695927296`). */
export function versionOf(text: string): string | null {
  return (
    text.split(/[\s()v,-]/).find((w) => w.split('.').length >= 2 && w.split('.').every((n) => /^\d+$/.test(n))) ?? null
  )
}

const PRERELEASE = /^(\d+(?:\.\d+)+)-((?:alpha|beta|rc|pre|preview|next|canary|dev|nightly)[0-9A-Za-z.]*)/i

/** The version with its pre-release (`0.3.0-rc.3`), which `versionOf` leaves out: what an update is weighed against. */
export function fullVersionOf(text: string): string | null {
  const version = versionOf(text)
  if (!version) return null
  for (const word of text.split(/[\s(),]/)) {
    const at = word.indexOf(version)
    const m = at >= 0 ? PRERELEASE.exec(word.slice(at)) : null
    if (m && m[1] === version) return `${version}-${m[2]}`
  }
  return version
}

/** Whether `latest` is past `installed`, a pre-release coming before its release (`0.3.0-rc.3` < `0.3.0`). */
export function newer(installed: string, latest: string): boolean {
  const parts = (v: string): [number[], string[] | null] => {
    const dash = v.indexOf('-')
    const core = (dash < 0 ? v : v.slice(0, dash)).split('.').map((n) => Number.parseInt(n, 10) || 0)
    return [core, dash < 0 ? null : v.slice(dash + 1).split('.')]
  }
  const [a, pa] = parts(installed)
  const [b, pb] = parts(latest)
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((b[i] ?? 0) !== (a[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0)
  if (!pa) return false
  if (!pb) return true
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === y) continue
    if (x === undefined) return true
    if (y === undefined) return false
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(y) > Number(x)
    if (nx !== ny) return nx
    return y > x
  }
  return false
}

/** The CLIs the service installs itself, on its host, each with its own installer. */
export const installable = (family: string): boolean =>
  ['claude', 'codex', 'gemini', 'grok', 'antigravity', 'dsh'].includes(family)
