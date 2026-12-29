import { useEffect, useState } from 'react'
import { loadHighlighterForLanguage } from '@/lib/shiki'
import { type DiffFile, sideText } from '@aries/core/diffRows'

export interface Token {
  content: string
  style?: Record<string, string>
}

export type Tokens = Map<string, Token[]>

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

export function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (NAMES[name]) return NAMES[name]
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  const ext = name.slice(dot + 1).toLowerCase()
  return EXT[ext] ?? ext
}

async function tokenize(file: DiffFile, lang: string): Promise<Tokens | null> {
  const loaded = await loadHighlighterForLanguage(lang, 'github')
  if (!loaded) return null
  const out: Tokens = new Map()
  file.hunks.forEach((hunk, hi) => {
    for (const side of ['old', 'new'] as const) {
      const { code, map } = sideText(hunk, side)
      if (!map.length) continue
      const { tokens } = loaded.highlighter.codeToTokens(code, {
        lang: loaded.langId,
        themes: { light: loaded.pair.light, dark: loaded.pair.dark },
        defaultColor: 'light',
      })
      tokens.forEach((line, i) => {
        const at = map[i]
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

const MAX_CACHED_LINES = 50_000
const MAX_CACHED_FILES = 150

interface CachedTokens {
  promise: Promise<Tokens | null>
  lines: number
}

export class TokenLruCache {
  private entries = new Map<string, CachedTokens>()
  private totalLines = 0

  constructor(
    readonly maxLines = MAX_CACHED_LINES,
    readonly maxFiles = MAX_CACHED_FILES,
  ) {}

  get(key: string): Promise<Tokens | null> | undefined {
    const hit = this.entries.get(key)
    if (!hit) return undefined
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit.promise
  }

  set(key: string, promise: Promise<Tokens | null>, lines: number): void {
    const existing = this.entries.get(key)
    if (existing) {
      this.totalLines -= existing.lines
      this.entries.delete(key)
    }
    const cost = Math.max(1, lines)
    this.entries.set(key, { promise, lines: cost })
    this.totalLines += cost
    while (this.entries.size > 1 && (this.totalLines > this.maxLines || this.entries.size > this.maxFiles)) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalLines -= oldest.lines
    }
  }

  delete(key: string, promise?: Promise<Tokens | null>): void {
    const existing = this.entries.get(key)
    if (!existing) return
    if (promise && existing.promise !== promise) return
    this.entries.delete(key)
    this.totalLines -= existing.lines
  }

  clear(): void {
    this.entries.clear()
    this.totalLines = 0
  }

  get size(): number {
    return this.entries.size
  }

  get lines(): number {
    return this.totalLines
  }
}

const cache = new TokenLruCache()

export function clearHighlightCache(): void {
  cache.clear()
}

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
      const created = tokenize(file, lang)
        .then((res) => {
          if (res === null) cache.delete(key, created)
          return res
        })
        .catch(() => {
          cache.delete(key, created)
          return null
        })
      pending = created
      cache.set(key, pending, size)
    }
    pending.then((t) => live && setTokens(t))
    return () => {
      live = false
    }
  }, [key, lang, size])
  return tokens
}
