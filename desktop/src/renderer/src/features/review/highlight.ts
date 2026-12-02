// Syntax colours for a diff's lines. Each hunk is highlighted a side at a
// time (its context with the added lines, its context with the removed
// ones), so a line inside a comment or a string reads as one. Shiki, and
// each language, load on first use.

import { useEffect, useState } from 'react'
import type { BundledLanguage, BundledTheme, HighlighterGeneric } from 'shiki'
import { type DiffFile, sideText } from './diff'

export interface Token {
  content: string
  style?: Record<string, string>
}

/** A file's tokens by `hunk:line`, one entry for every line shown. */
export type Tokens = Map<string, Token[]>

/** Past this, a file is shown without colours: highlighting it would stall the panel. */
const MAX_LINES = 4000

const EXT: Record<string, string> = {
  mjs: 'javascript',
  cjs: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  h: 'c',
  hpp: 'cpp',
  cc: 'cpp',
  mdx: 'mdx',
  yml: 'yaml',
  zsh: 'shell',
  sh: 'shell',
  bash: 'shell',
  lock: 'toml',
  gitignore: 'ini',
  env: 'ini',
  conf: 'ini',
  svg: 'xml',
  plist: 'xml',
}

const NAMES: Record<string, string> = { Dockerfile: 'docker', Makefile: 'make', 'Cargo.lock': 'toml', Justfile: 'just' }

/** The Shiki language a path's name suggests, or none. */
export function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (NAMES[name]) return NAMES[name]
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  const ext = name.slice(dot + 1).toLowerCase()
  return EXT[ext] ?? ext
}

let highlighter: Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> | null = null
const loaded = new Set<string>()

async function load(lang: string): Promise<HighlighterGeneric<BundledLanguage, BundledTheme> | null> {
  const shiki = await import('shiki')
  const id =
    lang in shiki.bundledLanguages ? lang : (shiki.bundledLanguagesAlias as Record<string, unknown>)[lang] ? lang : null
  if (!id) return null
  highlighter ??= shiki.createHighlighter({ themes: ['github-light-default', 'github-dark-default'], langs: [] })
  const h = await highlighter
  if (!loaded.has(id)) {
    await h.loadLanguage(id as BundledLanguage)
    loaded.add(id)
  }
  return h
}

async function tokenize(file: DiffFile, lang: string): Promise<Tokens | null> {
  const h = await load(lang)
  if (!h) return null
  const out: Tokens = new Map()
  file.hunks.forEach((hunk, hi) => {
    for (const side of ['old', 'new'] as const) {
      const { code, map } = sideText(hunk, side)
      if (!map.length) continue
      const { tokens } = h.codeToTokens(code, {
        lang: lang as BundledLanguage,
        themes: { light: 'github-light-default', dark: 'github-dark-default' },
        defaultColor: 'light',
      })
      tokens.forEach((line, i) => {
        const at = map[i]
        // A context line is in both sides: the new one's colours serve.
        if (at === undefined || (side === 'old' && hunk.lines[at]?.kind === 'context')) return
        out.set(
          `${hi}:${at}`,
          line.map((t) => ({ content: t.content, style: t.htmlStyle })),
        )
      })
    }
  })
  return out
}

// The last files highlighted, by their text: an update of the changes
// that leaves a file as it was does not highlight it again.
const cache = new Map<string, Promise<Tokens | null>>()

function keyOf(file: DiffFile): string {
  let hash = 2166136261
  for (const h of file.hunks) {
    for (const l of h.lines) {
      const s = l.kind[0] + l.content
      for (let i = 0; i < s.length; i++) hash = Math.imul(hash ^ s.charCodeAt(i), 16777619)
    }
  }
  return `${file.path}\0${file.hunks.length}\0${hash >>> 0}`
}

/** The file's tokens once highlighted; `null` until then, or when it is not. */
export function useTokens(file: DiffFile): Tokens | null {
  const [tokens, setTokens] = useState<Tokens | null>(null)
  const lang = languageOf(file.path)
  const size = file.hunks.reduce((n, h) => n + h.lines.length, 0)
  const key = lang && size > 0 && size <= MAX_LINES ? keyOf(file) : null
  useEffect(() => {
    if (!key || !lang) {
      setTokens(null)
      return
    }
    let live = true
    let pending = cache.get(key)
    if (!pending) {
      pending = tokenize(file, lang).catch(() => null)
      cache.set(key, pending)
      if (cache.size > 300) cache.delete(cache.keys().next().value as string)
    }
    pending.then((t) => live && setTokens(t))
    return () => {
      live = false
    }
    // `key` stands for the file's text: a new object with the same lines is the same file.
  }, [key, lang])
  return tokens
}
