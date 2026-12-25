import type { HighlighterCore, LanguageInput, ThemeInput } from 'shiki/core'
import type { Settings } from '@/store/settings'

export const CODE_THEMES = {
  github: {
    light: 'github-light-default',
    dark: 'github-dark-default',
    bg: null,
    fg: null,
  },
  dracula: {
    light: 'dracula',
    dark: 'dracula',
    bg: '#282a36',
    fg: '#f8f8f2',
  },
  solarized: {
    light: 'solarized-light',
    dark: 'solarized-dark',
    bg: 'var(--code-solarized)',
    fg: null,
  },
  nord: {
    light: 'nord',
    dark: 'nord',
    bg: '#2e3440',
    fg: '#d8dee9',
  },
} as const satisfies Record<
  Settings['codeTheme'],
  { light: string; dark: string; bg: string | null; fg: string | null }
>

export type CodeThemePair = (typeof CODE_THEMES)[Settings['codeTheme']]

type CodeThemeId = CodeThemePair['light'] | CodeThemePair['dark']

const THEME_LOADERS: Record<CodeThemeId, ThemeInput> = {
  'github-light-default': () => import('shiki/themes/github-light-default.mjs'),
  'github-dark-default': () => import('shiki/themes/github-dark-default.mjs'),
  dracula: () => import('shiki/themes/dracula.mjs'),
  'solarized-light': () => import('shiki/themes/solarized-light.mjs'),
  'solarized-dark': () => import('shiki/themes/solarized-dark.mjs'),
  nord: () => import('shiki/themes/nord.mjs'),
}

const LANG_LOADERS: Record<string, LanguageInput> = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  mdx: () => import('shiki/langs/mdx.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  make: () => import('shiki/langs/make.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  zig: () => import('shiki/langs/zig.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  prisma: () => import('shiki/langs/prisma.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  hcl: () => import('shiki/langs/hcl.mjs'),
  nix: () => import('shiki/langs/nix.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  just: () => import('shiki/langs/just.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
}

const LANG_ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  py: 'python',
  rs: 'rust',
  golang: 'go',
  h: 'c',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  rb: 'ruby',
  kt: 'kotlin',
  kts: 'kotlin',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  shell: 'shellscript',
  ps1: 'powershell',
  pwsh: 'powershell',
  yml: 'yaml',
  md: 'markdown',
  htm: 'html',
  svg: 'xml',
  plist: 'xml',
  patch: 'diff',
  dockerfile: 'docker',
  makefile: 'make',
  mk: 'make',
  gql: 'graphql',
  conf: 'ini',
  env: 'dotenv',
  gitignore: 'ini',
  properties: 'ini',
  protobuf: 'proto',
  tf: 'hcl',
  terraform: 'hcl',
  ex: 'elixir',
  exs: 'elixir',
  json5: 'jsonc',
  jsonlines: 'json',
  jsonl: 'json',
}

export function resolveLanguage(raw: string): string | null {
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  const id = LANG_ALIASES[normalized] ?? normalized
  return id in LANG_LOADERS ? id : null
}

let highlighterPromise: Promise<HighlighterCore> | null = null
let highlighterInstance: HighlighterCore | null = null
const loadedThemes = new Set<string>(['github-light-default', 'github-dark-default'])
const pendingThemes = new Map<string, Promise<void>>()
const loadedLangs = new Set<string>()
const pendingLangs = new Map<string, Promise<void>>()

const HTML_CACHE_MAX_BYTES = 16 * 1024 * 1024
const HTML_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024
const HTML_CACHE_MAX_ENTRIES = 400

interface HtmlCacheEntry {
  html: string
  bytes: number
}

const htmlCache = new Map<string, HtmlCacheEntry>()
let htmlCacheBytes = 0

function hashString(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  let h3 = 0x243f6a88
  let h4 = 0x85ebca6b
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
    h3 = Math.imul(h3 ^ (c + (i << 1)), 0xc2b2ae35)
    h4 = Math.imul(h4 + c + ((h4 << 5) ^ (h4 >>> 2)), 0x27d4eb2d)
  }
  return `${input.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${(h3 >>> 0).toString(36)}:${(h4 >>> 0).toString(36)}`
}

function cacheKey(code: string, lang: string, theme: Settings['codeTheme']): string {
  const resolved = resolveLanguage(lang) ?? lang.trim().toLowerCase()
  return `${theme}\0${resolved}\0${hashString(code)}`
}

export function clearHighlightCache(): void {
  htmlCache.clear()
  htmlCacheBytes = 0
}

export function highlightCacheStats(): { entries: number; bytes: number; maxBytes: number } {
  return { entries: htmlCache.size, bytes: htmlCacheBytes, maxBytes: HTML_CACHE_MAX_BYTES }
}

export function cachedHighlightHtml(
  code: string,
  lang: string,
  theme: Settings['codeTheme'] = 'github',
): string | null {
  const key = cacheKey(code, lang, theme)
  const hit = htmlCache.get(key)
  if (hit === undefined) return null
  htmlCache.delete(key)
  htmlCache.set(key, hit)
  return hit.html
}

export function storeHighlightHtml(
  code: string,
  lang: string,
  theme: Settings['codeTheme'],
  html: string,
  maxBytes = HTML_CACHE_MAX_BYTES,
): void {
  const key = cacheKey(code, lang, theme)
  const bytes = (html.length + key.length) * 2
  const entryLimit = Math.min(HTML_CACHE_MAX_ENTRY_BYTES, maxBytes)
  if (bytes > entryLimit) return
  const prev = htmlCache.get(key)
  if (prev) {
    htmlCacheBytes -= prev.bytes
    htmlCache.delete(key)
  }
  htmlCache.set(key, { html, bytes })
  htmlCacheBytes += bytes
  while (htmlCacheBytes > maxBytes || htmlCache.size > HTML_CACHE_MAX_ENTRIES) {
    const oldest = htmlCache.entries().next().value
    if (!oldest) break
    htmlCache.delete(oldest[0])
    htmlCacheBytes -= oldest[1].bytes
  }
}

async function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')])
    .then(([core, engine]) =>
      core.createHighlighterCore({
        themes: [THEME_LOADERS['github-light-default'], THEME_LOADERS['github-dark-default']],
        langs: [],
        engine: engine.createJavaScriptRegexEngine({ forgiving: true }),
      }),
    )
    .then((instance) => {
      highlighterInstance = instance
      return instance
    })
  return highlighterPromise
}

async function ensureTheme(h: HighlighterCore, name: CodeThemeId): Promise<void> {
  if (loadedThemes.has(name)) return
  let pending = pendingThemes.get(name)
  if (!pending) {
    pending = h
      .loadTheme(THEME_LOADERS[name])
      .then(() => {
        loadedThemes.add(name)
      })
      .finally(() => {
        pendingThemes.delete(name)
      })
    pendingThemes.set(name, pending)
  }
  await pending
}

async function ensureLanguage(h: HighlighterCore, id: string): Promise<void> {
  if (loadedLangs.has(id)) return
  const loader = LANG_LOADERS[id]
  if (!loader) return
  let pending = pendingLangs.get(id)
  if (!pending) {
    pending = h
      .loadLanguage(loader)
      .then(() => {
        loadedLangs.add(id)
      })
      .finally(() => {
        pendingLangs.delete(id)
      })
    pendingLangs.set(id, pending)
  }
  await pending
}

export async function loadHighlighterForLanguage(
  lang: string,
  theme: Settings['codeTheme'] = 'github',
): Promise<{
  highlighter: HighlighterCore
  langId: string
  pair: CodeThemePair
} | null> {
  const id = resolveLanguage(lang)
  if (!id) return null
  const highlighter = await getHighlighter()
  const pair = CODE_THEMES[theme] ?? CODE_THEMES.github
  await Promise.all([
    ensureTheme(highlighter, pair.light),
    ensureTheme(highlighter, pair.dark),
    ensureLanguage(highlighter, id),
  ])
  return { highlighter, langId: id, pair }
}

export function highlightCodeHtmlSync(
  code: string,
  lang: string,
  theme: Settings['codeTheme'] = 'github',
  cache = true,
): string | null {
  const hit = cachedHighlightHtml(code, lang, theme)
  if (hit !== null) return hit
  const id = resolveLanguage(lang)
  if (!id || !highlighterInstance) return null
  const pair = CODE_THEMES[theme] ?? CODE_THEMES.github
  if (!loadedThemes.has(pair.light) || !loadedThemes.has(pair.dark) || !loadedLangs.has(id)) return null
  const html = highlighterInstance.codeToHtml(code, {
    lang: id,
    themes: { light: pair.light, dark: pair.dark },
    defaultColor: 'light',
  })
  if (cache) storeHighlightHtml(code, lang, theme, html)
  return html
}

export async function highlightCodeHtml(
  code: string,
  lang: string,
  theme: Settings['codeTheme'] = 'github',
  cache = true,
): Promise<string | null> {
  const hit = cachedHighlightHtml(code, lang, theme)
  if (hit !== null) return hit
  const loaded = await loadHighlighterForLanguage(lang, theme)
  if (!loaded) return null
  const html = loaded.highlighter.codeToHtml(code, {
    lang: loaded.langId,
    themes: { light: loaded.pair.light, dark: loaded.pair.dark },
    defaultColor: 'light',
  })
  if (cache) storeHighlightHtml(code, lang, theme, html)
  return html
}
