// The pictures of messages a device sent through the bridge, given back
// when it asks (`aries_pictures_request`): the service's history has a
// message's words alone. They are kept under `sent-pictures` in the data
// folder, a file per message (its id, or its words' hash); failing that,
// they come from the agent's own record of the conversation (Claude Code's
// `projects/<folder>/*.jsonl`, Codex's `sessions/**/*.jsonl`).

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataPath, isObject } from './files'

const dir = (): string => dataPath('sent-pictures')

/** A name a file can have, whatever the id holds. */
const idKey = (id: string): string =>
  [...id]
    .filter((c) => /[A-Za-z0-9-]/.test(c))
    .slice(0, 80)
    .join('')

/** The same for the same words on every run (FNV-1a over the trimmed words). */
export function textKey(text: string): string {
  let h = 0xcbf29ce484222325n
  for (const b of Buffer.from(text.trim(), 'utf8')) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return `t-${h.toString(16).padStart(16, '0')}`
}

function sameWords(words: string): string[] {
  try {
    const v = JSON.parse(readFileSync(join(dir(), `${words}.json`), 'utf8')) as { see?: unknown }
    return Array.isArray(v.see)
      ? v.see
          .filter((i): i is string => typeof i === 'string')
          .map(idKey)
          .filter(Boolean)
      : []
  } catch {
    return []
  }
}

function write(key: string, pictures: string[]): void {
  if (!key || pictures.length === 0) return
  // Megabytes, at times: not waited for.
  mkdirSync(dir(), { recursive: true })
  void writeFile(join(dir(), `${key}.json`), JSON.stringify(pictures)).catch(() => {})
}

/** Keeps `pictures` (data URIs) for the message with this id, and under its words too. */
export function keep(messageId: string, text: string, pictures: string[]): void {
  const key = idKey(messageId)
  if (!key || pictures.length === 0) return
  if (text.trim()) {
    mkdirSync(dir(), { recursive: true })
    const words = textKey(text)
    const ids = sameWords(words)
    if (!ids.includes(key)) {
      ids.push(key)
      writeFileSync(join(dir(), `${words}.json`), JSON.stringify({ see: ids }))
    }
  }
  write(key, pictures)
}

/** Keeps them for a message known by its words alone (the one that starts a conversation). */
export const keepForText = (text: string, pictures: string[]): void => write(textKey(text), pictures)

function read(key: string, depth = 0): string[] | null {
  try {
    const v = JSON.parse(readFileSync(join(dir(), `${key}.json`), 'utf8')) as unknown
    if (Array.isArray(v)) return v.filter((p): p is string => typeof p === 'string')
    if (isObject(v) && depth < 2) {
      const last = sameWords(key).at(-1)
      return last ? read(last, depth + 1) : null
    }
    return null
  } catch {
    return null
  }
}

/** The pictures kept for a message: by its id, else by its words. */
export function of(messageId: string, text: string): string[] {
  const key = idKey(messageId)
  return (key ? read(key) : null) ?? (text.trim() ? read(textKey(text)) : null) ?? []
}

/** Keeps the pictures a device's message carries: under its id, or its words. */
export function keepFrom(frame: unknown): void {
  const m = isObject(frame) ? frame.message : undefined
  if (!isObject(m) || !Array.isArray(m.images)) return
  const pictures = m.images.flatMap((i) =>
    isObject(i) && typeof i.mimeType === 'string' && typeof i.data === 'string'
      ? [`data:${i.mimeType};base64,${i.data}`]
      : [],
  )
  if (pictures.length === 0) return
  if (typeof m.messageId === 'string') keep(m.messageId, typeof m.text === 'string' ? m.text : '', pictures)
  else {
    const text = typeof m.initialPrompt === 'string' ? m.initialPrompt : typeof m.text === 'string' ? m.text : null
    if (text !== null) keepForText(text, pictures)
  }
}

// ------------------------------------------------- the agents' own records

/** Where Claude Code and Codex keep their conversations here. */
function roots(): { claude: string[]; codex: string[] } {
  const home = homedir()
  const configured = (process.env.CLAUDE_CONFIG_DIR ?? '').trim()
  const claude = configured
    ? configured.split(',').map((d) => join(d.trim(), 'projects'))
    : [join(home, '.config/claude/projects'), join(home, '.claude/projects')]
  const codexHome = process.env.CODEX_HOME || join(home, '.codex')
  const codex = [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
  return { claude: claude.filter((p) => existsSync(p)), codex: codex.filter((p) => existsSync(p)) }
}

/** The `.jsonl` files under `dir`, the latest first. */
function records(root: string): string[] {
  const out: { path: string; at: number }[] = []
  const walk = (d: string, depth: number) => {
    let names: string[]
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(d, name)
      try {
        const s = statSync(path)
        if (s.isDirectory()) {
          if (depth < 8) walk(path, depth + 1)
        } else if (name.endsWith('.jsonl')) out.push({ path, at: s.mtimeMs })
      } catch {}
    }
  }
  walk(root, 0)
  return out.sort((a, b) => b.at - a.at).map((f) => f.path)
}

const claudeFolder = (cwd: string): string => [...cwd].map((c) => (/[A-Za-z0-9]/.test(c) ? c : '-')).join('')

function claudePictures(line: string): string[] {
  try {
    const v = JSON.parse(line) as { message?: { content?: unknown } }
    const blocks = Array.isArray(v.message?.content) ? v.message.content : []
    return blocks.flatMap((b) => {
      if (!isObject(b) || b.type !== 'image' || !isObject(b.source)) return []
      const { media_type: media, data } = b.source
      return typeof media === 'string' && typeof data === 'string' && media.startsWith('image/')
        ? [`data:${media};base64,${data}`]
        : []
    })
  } catch {
    return []
  }
}

function codexPictures(line: string, id: string, text: string): string[] | null {
  try {
    const v = JSON.parse(line) as { payload?: Record<string, unknown> }
    const message = v.payload
    if (!isObject(message) || message.role !== 'user' || !Array.isArray(message.content)) return null
    const content = message.content
    const of = (kind: string, field: string) =>
      content.flatMap((c) =>
        isObject(c) && c.type === kind && typeof c[field] === 'string' ? [c[field] as string] : [],
      )
    const sameId = !!id && message.id === id
    const words = (t: string) =>
      t.replaceAll('</image>', ' ').replaceAll('<image>', ' ').split(/\s+/).filter(Boolean).join(' ')
    const texts = of('input_text', 'text')
    const sameWordsHere = !!text && (texts.some((t) => t.trim() === text) || words(texts.join(' ')) === words(text))
    if (!sameId && !sameWordsHere) return null
    const pictures = of('input_image', 'image_url').filter((u) => u.startsWith('data:image/'))
    return pictures.length ? pictures : null
  } catch {
    return null
  }
}

const missed = new Set<string>()

/** The pictures of the message with this id (or, for Codex, these words) in the conversations of `cwd`. */
export async function findInRecords(cwd: string, messageId: string, words: string): Promise<string[]> {
  const key = `${cwd}\n${messageId}\n${words}`
  if (missed.has(key)) return []
  const text = words.trim()
  const { claude, codex } = roots()
  if (/^[0-9a-fA-F-]{36}$/.test(messageId)) {
    const needle = `"uuid":"${messageId}"`
    let line: string | undefined
    claudeLook: for (const root of claude) {
      for (const file of records(cwd ? join(root, claudeFolder(cwd)) : root)) {
        const body = await readFile(file, 'utf8').catch(() => '')
        line = body.split('\n').find((l) => l.includes(needle))
        if (line) break claudeLook
      }
    }
    const found = line ? claudePictures(line) : []
    if (found.length) return found
  }
  if (messageId || text) {
    const files = codex.flatMap(records).slice(0, 300)
    for (const file of files) {
      const body = await readFile(file, 'utf8').catch(() => '')
      const lines = body.split('\n')
      if (cwd) {
        try {
          const meta = JSON.parse(lines[0] ?? '') as { payload?: { cwd?: unknown } }
          if (typeof meta.payload?.cwd === 'string' && meta.payload.cwd !== cwd) continue
        } catch {}
      }
      for (const line of lines.reverse()) {
        if (!line.includes('input_image')) continue
        const found = codexPictures(line, messageId, text)
        if (found) return found
      }
    }
  }
  missed.add(key)
  return []
}
