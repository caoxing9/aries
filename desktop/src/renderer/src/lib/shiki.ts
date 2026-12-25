import type { BundledLanguage, BundledTheme, HighlighterGeneric } from 'shiki'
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
  { light: BundledTheme; dark: BundledTheme; bg: string | null; fg: string | null }
>

export type CodeThemePair = (typeof CODE_THEMES)[Settings['codeTheme']]

let highlighterPromise: Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> | null = null
const loadedThemes = new Set<string>(['github-light-default', 'github-dark-default'])
const pendingThemes = new Map<string, Promise<void>>()
const loadedLangs = new Set<string>()
const pendingLangs = new Map<string, Promise<void>>()

const HTML_CACHE_MAX = 200
const htmlCache = new Map<string, string>()

function cacheKey(code: string, lang: string, theme: Settings['codeTheme']): string {
  return `${theme}\0${lang}\0${code}`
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
  return hit
}

function storeHighlightHtml(code: string, lang: string, theme: Settings['codeTheme'], html: string): void {
  const key = cacheKey(code, lang, theme)
  htmlCache.delete(key)
  htmlCache.set(key, html)
  if (htmlCache.size > HTML_CACHE_MAX) {
    const oldest = htmlCache.keys().next().value
    if (oldest !== undefined) htmlCache.delete(oldest)
  }
}

async function ensureTheme(h: HighlighterGeneric<BundledLanguage, BundledTheme>, name: BundledTheme): Promise<void> {
  if (loadedThemes.has(name)) return
  let pending = pendingThemes.get(name)
  if (!pending) {
    pending = h
      .loadTheme(name)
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

async function ensureLanguage(
  h: HighlighterGeneric<BundledLanguage, BundledTheme>,
  id: BundledLanguage,
): Promise<void> {
  if (loadedLangs.has(id)) return
  let pending = pendingLangs.get(id)
  if (!pending) {
    pending = h
      .loadLanguage(id)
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
  highlighter: HighlighterGeneric<BundledLanguage, BundledTheme>
  langId: BundledLanguage
  pair: CodeThemePair
} | null> {
  const shiki = await import('shiki')
  const id = (shiki.bundledLanguagesAlias as Record<string, unknown>)[lang]
    ? lang
    : lang in shiki.bundledLanguages
      ? lang
      : null
  if (!id) return null
  highlighterPromise ??= shiki.createHighlighter({
    themes: ['github-light-default', 'github-dark-default'],
    langs: [],
  })
  const highlighter = await highlighterPromise
  const pair = CODE_THEMES[theme] ?? CODE_THEMES.github
  await Promise.all([ensureTheme(highlighter, pair.light), ensureTheme(highlighter, pair.dark)])
  await ensureLanguage(highlighter, id as BundledLanguage)
  return { highlighter, langId: id as BundledLanguage, pair }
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
