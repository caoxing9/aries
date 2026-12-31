import { isZh, t, tf } from './i18n'
import type { Agent } from './model'
import type { Compaction, Item } from './timeline'

export interface QuotePiece {
  markdown: string
  quoted?: string
}

function trimNewlines(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && s.charCodeAt(start) === 10) start++
  while (end > start && s.charCodeAt(end - 1) === 10) end--
  return start === 0 && end === s.length ? s : s.slice(start, end)
}

export function quotePieces(text: string): QuotePiece[] {
  const pieces: QuotePiece[] = []
  let fence: { char: string; len: number } | null = null
  const push = (line: string, quote: boolean) => {
    let words: string | undefined
    if (quote) {
      const rest = line.trimStart().slice(1)
      words = rest.startsWith(' ') ? rest.slice(1) : rest
    }
    const last = pieces[pieces.length - 1]
    if (last && (last.quoted !== undefined) === quote) {
      last.markdown += `\n${line}`
      if (last.quoted !== undefined && words !== undefined) last.quoted += `\n${words}`
    } else pieces.push({ markdown: line, quoted: words })
  }
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length
    const trimmed = line.trimStart()
    if (fence) {
      if (lead < 4) {
        const m = /^(`{3,}|~{3,})[ \t]*\r?$/.exec(trimmed)
        if (m && m[1][0] === fence.char && m[1].length >= fence.len) fence = null
      }
      push(line, false)
      continue
    }
    if (lead < 4) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed)
      if (m && (m[1][0] === '~' || !trimmed.slice(m[1].length).includes('`'))) {
        fence = { char: m[1][0], len: m[1].length }
        push(line, false)
        continue
      }
    }
    push(line, lead < 4 && trimmed.startsWith('>'))
  }
  return pieces
    .map((p) => ({ markdown: trimNewlines(p.markdown), quoted: p.quoted?.trim() }))
    .filter((p) => p.markdown.trim())
}

export function isPath(s: string): boolean {
  const p = s.trim()
  return (
    p.length < 1024 &&
    !p.includes('\n') &&
    !p.includes('://') &&
    ((p.startsWith('/') && !p.startsWith('//') && p.slice(1).includes('/')) || p.startsWith('~/'))
  )
}

export function fileOf(path: string): string {
  let file = path.trim()
  for (let i = 0; i < 2; i++) {
    const m = /^(.*):(\d+)$/.exec(file)
    if (!m) break
    file = m[1]
  }
  return file
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function normalize(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '.') continue
    if (part === '..' && out.length > 1) out.pop()
    else if (part !== '..') out.push(part)
  }
  return out.join('/')
}

export function fileOfLink(url: string, base?: string): string | null {
  let path = url.trim()
  const file = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(path)
  if (file) {
    path = normalize(decode(file[1]))
  } else if (base && path && !/^[a-z][a-z0-9+.-]*:|^[#?/~]/i.test(path)) {
    path = normalize(`${base.replace(/\/+$/, '')}/${decode(path)}`)
  } else {
    path = decode(path)
  }
  const at = path.lastIndexOf('#L')
  if (at >= 0) {
    const n = /^\d+/.exec(path.slice(at + 2))?.[0]
    path = n ? `${path.slice(0, at)}:${n}` : path.slice(0, at)
  }
  return isPath(path) ? path : null
}

export function folderOf(file: string): string {
  const trimmed = file.replace(/\/+$/, '')
  const i = trimmed.lastIndexOf('/')
  const parent = i <= 0 ? '/' : trimmed.slice(0, i)
  const home = /^\/Users\/[^/]+/.exec(parent)?.[0]
  return home ? `~${parent.slice(home.length)}` : parent
}

export const nameOf = (path: string): string => path.replace(/\/+$/, '').split('/').pop() ?? path

export function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export const isPicture = (ext: string): boolean =>
  ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp', 'tiff', 'svg'].includes(ext)

export function colorOf(ext: string): [string, string] {
  if (['ppt', 'pptx', 'key'].includes(ext)) return ['#c4501f', '#f08a5d']
  if (['doc', 'docx', 'pages', 'rtf'].includes(ext)) return ['#2b5fb8', '#7aa7f0']
  if (['xls', 'xlsx', 'csv', 'tsv', 'numbers'].includes(ext)) return ['#217346', '#5fc48d']
  if (ext === 'pdf') return ['#c0392b', '#f07a6e']
  if (['md', 'txt'].includes(ext)) return ['#5b5b66', '#b4b4be']
  if (['mp4', 'mov', 'mkv', 'webm', 'mp3', 'wav', 'm4a'].includes(ext)) return ['#7a3fb8', '#b990f0']
  if (['zip', 'tar', 'gz', 'dmg', '7z', 'rar'].includes(ext)) return ['#8a5e14', '#d9a85c']
  if (['html', 'htm'].includes(ext)) return ['#d2551e', '#f29a6b']
  return ['#4a5260', '#a0a8b8']
}

export function fileUrl(path: string): string {
  return `aries-file://local${path.split('/').map(encodeURIComponent).join('/')}`
}

export function fileKind(name: string): { icon: string; tone: string; word: string } {
  const ext = extOf(name)
  let icon = 'file'
  let tone = 'var(--muted-foreground)'
  let word = t('File')
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic'].includes(ext))
    [icon, tone, word] = ['image', 'var(--primary)', t('Image')]
  else if (ext === 'pdf') [icon, tone, word] = ['text', 'light-dark(#c2412d,#f08a74)', 'PDF']
  else if (['xls', 'xlsx', 'csv', 'numbers'].includes(ext))
    [icon, tone, word] = ['text', 'light-dark(#2f7d4a,#7cc994)', t('Spreadsheet')]
  else if (['ppt', 'pptx', 'key'].includes(ext))
    [icon, tone, word] = ['layers', 'light-dark(#c76a1c,#f0a868)', t('Slides')]
  else if (['doc', 'docx', 'rtf', 'pages', 'epub'].includes(ext))
    [icon, tone, word] = ['text', 'light-dark(#2f5fb3,#8fb3f0)', t('Document')]
  else if (['zip', 'tar', 'gz', 'tgz', '7z', 'dmg'].includes(ext))
    [icon, tone, word] = ['archive', 'var(--muted-foreground)', t('Archive')]
  else if (['mp3', 'wav', 'm4a', 'aac', 'flac', 'mp4', 'mov', 'webm'].includes(ext))
    [icon, tone, word] = ['play', 'var(--primary)', t('Media')]
  else if (['html', 'htm'].includes(ext)) [icon, tone, word] = ['globe', 'var(--primary)', t('Web page')]
  if (word !== 'PDF' && ext) word = `${word} · ${ext.toUpperCase()}`
  return { icon, tone, word }
}

export function middleCut(name: string, max: number): string {
  const chars = Array.from(name)
  if (chars.length <= max) return name
  const tail = Math.floor((max - 1) / 2)
  const head = max - 1 - tail
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function boardKindLabel(kind: string): string {
  switch (kind) {
    case 'verdict':
      return t('Verdict')
    case 'file':
      return t('File')
    case 'diff':
      return t('Diff')
    default:
      return t('Memo')
  }
}

export function shortDir(path: string): string {
  const i = path.lastIndexOf('/')
  if (i < 0) return ''
  return path.slice(0, i).split('/').slice(-2).join('/')
}

export interface Note {
  quote: string
  comment: string
  draft: boolean
}

const HEAD = 'Notes on your reply:\n\n'
const END = '\n\n(End of notes)'

export function withNotes(notes: Note[], message: string): string {
  const sent = notes.filter((n) => !n.draft)
  if (!sent.length) return message
  const blocks = sent.map((n) => {
    const quote = n.quote
      .trim()
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>'))
      .join('\n')
    const comment = n.comment.trim()
    return comment ? `${quote}\n${comment}` : quote
  })
  const body = message.trim()
  return `${HEAD}${blocks.join('\n\n')}${END}${body ? `\n\n${body}` : ''}`
}

export function splitNotes(text: string): [Note[], string] {
  if (!text.startsWith(HEAD)) return [[], text]
  const rest = text.slice(HEAD.length)
  const end = rest.indexOf(END)
  if (end < 0) return [[], text]
  const notes: Note[] = []
  let gap = true
  for (const line of rest.slice(0, end).split('\n')) {
    const quoted = line.startsWith('> ') ? line.slice(2) : line === '>' ? '' : null
    const last = notes[notes.length - 1]
    if (quoted !== null && last && !gap && !last.comment) last.quote += `\n${quoted}`
    else if (quoted !== null) notes.push({ quote: quoted, comment: '', draft: false })
    else if (last && (last.comment || line)) last.comment += last.comment ? `\n${line}` : line
    gap = line === ''
  }
  for (const n of notes) n.comment = n.comment.trim()
  return [notes, rest.slice(end + END.length).replace(/^\n+/, '')]
}

export interface QuotedContext {
  source: string
  provider?: string
  model?: string
  kind?: string
  text: string
}

const QUOTE_HEAD = 'Referenced context:\n\n'
const QUOTE_END = '\n\n(End of referenced context)'

function normalizeQuoteText(s: string): string {
  let start = 0
  let cursor = 0
  while (cursor < s.length) {
    const ch = s.charCodeAt(cursor)
    if (ch === 32 || ch === 9) {
      cursor++
    } else if (ch === 10) {
      cursor++
      start = cursor
    } else {
      break
    }
  }
  let end = s.length
  while (end > start) {
    const ch = s.charCodeAt(end - 1)
    if (ch === 32 || ch === 9 || ch === 10) end--
    else break
  }
  return start === 0 && end === s.length ? s : s.slice(start, end)
}

export function withQuotes(quotes: readonly QuotedContext[], message: string): string {
  const valid = quotes.filter((q) => q.text.trim())
  if (!valid.length) return message
  const blocks = valid.map((q) => {
    const label = (q.source || 'Context').replace(/\s+/g, ' ').trim()
    const prov = q.provider?.trim() ?? ''
    const mod = q.model?.trim() ?? ''
    const kind = q.kind?.trim() ?? ''
    const attrParts: string[] = []
    if (prov && mod) attrParts.push(`${prov}/${mod}`)
    else if (prov) attrParts.push(prov)
    else if (mod) attrParts.push(`/${mod}`)
    if (kind) attrParts.push(`kind:${kind}`)
    const header = attrParts.length ? `### ${label} [by: ${attrParts.join('; ')}]` : `### ${label}`
    const normalized = normalizeQuoteText(q.text)
    const quoted = normalized
      .split('\n')
      .map((l) => (l.length > 0 ? `> ${l}` : '>'))
      .join('\n')
    return `${header}\n${quoted}`
  })
  const body = message.trim()
  return `${QUOTE_HEAD}${blocks.join('\n\n')}${QUOTE_END}${body ? `\n\n${body}` : ''}`
}

export function splitQuotes(text: string): [QuotedContext[], string] {
  if (!text.startsWith(QUOTE_HEAD)) return [[], text]
  const rest = text.slice(QUOTE_HEAD.length)
  const end = rest.indexOf(QUOTE_END)
  if (end < 0) return [[], text]
  const quotes: QuotedContext[] = []
  let current: { meta: Omit<QuotedContext, 'text'>; lines: string[] } | null = null
  const flush = () => {
    if (!current) return
    while (current.lines.length && !current.lines[current.lines.length - 1].trim()) current.lines.pop()
    const body = current.lines.join('\n')
    if (body.trim()) quotes.push({ ...current.meta, text: body })
    current = null
  }
  for (const line of rest.slice(0, end).split('\n')) {
    if (line.startsWith('### ')) {
      flush()
      const raw = line.slice(4).trim()
      const metaMatch = /^(.*?)\s+\[by:\s*([^\]]+)\]$/.exec(raw)
      if (metaMatch) {
        const source = metaMatch[1].trim() || raw
        let provider: string | undefined
        let model: string | undefined
        let kind: string | undefined
        for (const seg of metaMatch[2].split(';').map((s) => s.trim())) {
          if (!seg) continue
          if (seg.startsWith('kind:')) {
            kind = seg.slice(5).trim() || undefined
          } else if (seg.startsWith('/')) {
            model = seg.slice(1).trim() || undefined
          } else {
            const slash = seg.indexOf('/')
            if (slash >= 0) {
              provider = seg.slice(0, slash).trim() || undefined
              model = seg.slice(slash + 1).trim() || undefined
            } else {
              provider = seg
            }
          }
        }
        current = {
          meta: {
            source,
            ...(provider ? { provider } : {}),
            ...(model ? { model } : {}),
            ...(kind ? { kind } : {}),
          },
          lines: [],
        }
      } else {
        current = { meta: { source: raw || 'Context' }, lines: [] }
      }
      continue
    }
    const quoted = line.startsWith('> ') ? line.slice(2) : line === '>' ? '' : null
    if (quoted !== null) {
      if (!current) current = { meta: { source: 'Context' }, lines: [] }
      current.lines.push(quoted)
    }
  }
  flush()
  return [quotes, rest.slice(end + QUOTE_END.length).replace(/^\n+/, '')]
}

export const bodyOf = (text: string): string => {
  const [, afterNotes] = splitNotes(text)
  const [, afterQuotes] = splitQuotes(afterNotes)
  const [, finalBody] = splitNotes(afterQuotes)
  return finalBody
}

export const CONTEXT_MARK = '\n\n--- The conversation "'

export function conversationContext(a: Agent, items: readonly Item[]): string {
  const lines = items
    .filter(
      (i): i is Extract<Item, { kind: 'user' | 'assistant' }> =>
        (i.kind === 'user' || i.kind === 'assistant') && !!i.text.trim(),
    )
    .slice(-12)
    .map((i) => {
      const text = i.text.trim()
      const cut = Array.from(text).slice(0, 1200).join('')
      return `[${i.kind}] ${cut}${cut.length < text.length ? '…' : ''}`
    })
  let record: string | null = null
  if (a.sessionId) {
    if (a.provider === 'claude') {
      const folder = a.cwd.replace(/[^A-Za-z0-9]/g, '-')
      record = `~/.claude/projects/${folder}/${a.sessionId}.jsonl (Claude Code's record, one JSON object a line)`
    } else if (a.provider === 'codex')
      record = `the file under ~/.codex/sessions whose name ends in ${a.sessionId}.jsonl (Codex's record)`
    else record = `session ${a.sessionId} of ${a.provider}`
  }
  let out = `--- The conversation "${a.title}" (${a.provider} in ${a.cwd}), which this message refers to:\n`
  out += lines.length ? `${lines.join('\n')}\n` : '(None of its messages are at hand here.)\n'
  if (record) out += `Its whole record: ${record}\n`
  out += `Aries conversation id: ${a.id}\n`
  out += `To send that conversation a message when the user asks you to (it arrives there as a new turn, marked as from this conversation, and its reply at the end of that turn comes back here by itself: don't wait or check): the \`orch_send\` tool with {"workerId":"${a.id}","prompt":"…"}, or \`aries worker send ${a.id} <<'EOF'\` … \`EOF\`. Write the message yourself, in your own words: what you think and what you want it to do, with the context it needs. Don't pass the user's words on as they are.\n`
  return `${out}---`
}

export function referredNames(text: string): Set<string> {
  const names = new Set<string>()
  const at = text.indexOf(CONTEXT_MARK)
  if (at < 0) return names
  for (const m of text.slice(at).matchAll(/^--- The conversation "(.*)" \(/gm)) names.add(m[1])
  return names
}

export function splitConversationMentions(
  text: string,
  names: ReadonlySet<string>,
): ({ text: string } | { conversation: string })[] {
  if (!names.size || !text.includes('《')) return [{ text }]
  const out: ({ text: string } | { conversation: string })[] = []
  const titles = [...names].sort((a, b) => b.length - a.length)
  let at = 0
  for (let start = text.indexOf('《'); start >= 0; start = text.indexOf('《', Math.max(start + 1, at))) {
    const title = titles.find((name) => text.startsWith(name, start + 1) && text[start + name.length + 1] === '》')
    if (!title) continue
    if (start > at) out.push({ text: text.slice(at, start) })
    out.push({ conversation: title })
    at = start + title.length + 2
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

export function messageBody(text: string): { words: string; referred: Set<string> } {
  const body = bodyOf(text)
  if (body.startsWith(CONTEXT_MARK.trimStart())) return { words: '', referred: new Set() }
  const at = body.indexOf(CONTEXT_MARK)
  return {
    words: at >= 0 ? body.slice(0, at).trimEnd() : body,
    referred: at >= 0 ? referredNames(body) : new Set(),
  }
}

export function messageWords(text: string): string {
  return messageBody(text).words
}

export function onlyPictureNames(text: string, names: readonly string[]): boolean {
  return names.length > 0 && text.trim() === names.map((n) => `[${n}]`).join(' ')
}

export function sentSegments(
  text: string,
  attachmentNames?: ReadonlySet<string>,
): ({ text: string } | { chip: string })[] {
  const out: ({ text: string } | { chip: string })[] = []
  const re = /\[([^[\]\n]+)\]/g
  let at = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]
    if (!attachmentNames?.has(name) && (name.length > 160 || !/\.[A-Za-z0-9]{1,8}$/.test(name) || name.trim() !== name))
      continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ chip: name })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

export function sentContent(text: string, referred: ReadonlySet<string>, labels: ReadonlySet<string>) {
  const out: ({ text: string } | { conversation: string } | { chip: string })[] = []
  for (const part of splitConversationMentions(text, referred)) {
    if ('text' in part) out.push(...sentSegments(part.text, labels))
    else out.push(part)
  }
  return out
}

export function sentAt(iso: string | undefined, now = new Date()): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`
  if (at.toDateString() === now.toDateString()) return time
  if (at.getFullYear() === now.getFullYear()) return `${at.getMonth() + 1}/${at.getDate()} ${time}`
  return `${at.getFullYear()}/${at.getMonth() + 1}/${at.getDate()}`
}

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function chatTime(iso: string | undefined, now = new Date(), zh = isZh()): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOf(now) - startOf(at)) / 86_400_000)
  if (days === 0) return hhmm
  if (days === 1) return zh ? `昨天 ${hhmm}` : `Yesterday ${hhmm}`
  if (at.getFullYear() === now.getFullYear()) {
    return zh
      ? `${at.getMonth() + 1}月${at.getDate()}日 ${hhmm}`
      : `${MONTHS_EN[at.getMonth()]} ${at.getDate()}, ${hhmm}`
  }
  return zh
    ? `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日 ${hhmm}`
    : `${MONTHS_EN[at.getMonth()]} ${at.getDate()}, ${at.getFullYear()} ${hhmm}`
}

export function elapsed(secs: number): string {
  if (secs < 1) return '<1s'
  if (secs < 60) return `${secs}s`
  if (secs < 3600) {
    const m = Math.floor(secs / 60)
    const s = secs % 60
    return s > 0 ? `${m}m ${s}s` : `${m}m`
  }
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

export function elapsedLive(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  return s < 1 ? '0s' : elapsed(s)
}

export function formatElapsedMs(ms: number): string {
  return elapsedLive(Math.max(0, Math.floor(ms / 1000)))
}

export function tookLabel(secs: number, zh = isZh()): string {
  const dur = elapsed(secs)
  return zh ? `用时 ${dur}` : `Took ${dur}`
}

export function workedLabel(secs: number | undefined, zh = isZh()): string {
  if (!secs || secs < 1) return zh ? '工作过程' : 'Work details'
  if (!zh) return `Worked for ${elapsed(secs)}`
  const hours = Math.floor(secs / 3600)
  const minutes = Math.floor((secs % 3600) / 60)
  const seconds = secs % 60
  const parts = []
  if (hours) parts.push(`${hours} 小时`)
  if (minutes) parts.push(`${minutes} 分钟`)
  if (seconds && !hours) parts.push(`${seconds} 秒`)
  return `工作了 ${parts.join(' ')}`
}

export function workingLabel(secs: number, zh = isZh()): string {
  const dur = elapsedLive(secs)
  return zh ? `工作中 ${dur}` : `Working ${dur}`
}

export function runTime(secs: number): string {
  return elapsedLive(secs)
}

export function compactionLabels(item: Compaction) {
  const title = {
    loading: t('Compacting context…'),
    completed: t('Context compacted'),
    failed: t('Context compaction failed'),
    canceled: t('Context compaction canceled'),
    unconfirmed: t('Context compaction unconfirmed'),
  }[item.status]
  const trigger =
    item.trigger === 'manual' ? t('Manual compaction') : item.trigger === 'auto' ? t('Auto compaction') : ''
  const { beforeTokens: before, afterTokens: after, windowTokens: size } = item
  if (item.status !== 'completed' || before === undefined || after === undefined) {
    return { title, trigger, change: '', tokens: '' }
  }
  const tokens = tf('{} → {} tokens', before.toLocaleString('en-US'), after.toLocaleString('en-US'))
  const pct = (used: number, max: number) => Math.round((used / max) * 100)
  const change =
    size && before <= size && after <= size && pct(before, size) !== pct(after, size)
      ? `${pct(before, size)}% → ${pct(after, size)}%`
      : tokens
  return { title, trigger, change, tokens }
}

export function retryWords(item: Extract<Item, { kind: 'retry' }>, waiting: boolean): string {
  const why = (item.status !== undefined ? `${item.status} ${item.error}` : item.error).trim()
  const secs = Math.max(1, Math.ceil(item.delayMs / 1000))
  if (waiting) {
    if (item.resuming) {
      return item.max > 0
        ? tf('Network interrupted · resuming ({}/{})…', item.attempt, item.max)
        : t('Network interrupted · resuming…')
    }
    if (item.waitingForNetwork) {
      return item.max > 0
        ? tf('Waiting for network · retry {}/{}', item.attempt, item.max)
        : t('Waiting for network · will resume automatically')
    }
    if (item.source === 'aries' && item.max > 0) {
      return tf('Network interrupted · auto-resuming {}/{} in {} s', item.attempt, item.max, secs)
    }
    if (item.max > 0 && item.delayMs > 0) {
      return tf('Request failed ({}) · retrying {}/{} in {} s', why, item.attempt, item.max, secs)
    }
    return why
      ? tf('Request failed ({}) · retrying ({})', why, item.attempt)
      : tf('Request failed · retrying ({})', item.attempt)
  }
  if (item.source === 'aries') {
    return item.attempt === 1
      ? t('Network interrupted · retried 1 time')
      : tf('Network interrupted · retried {} times', item.attempt)
  }
  return why ? tf('Request retried {} times ({})', item.attempt, why) : tf('Request retried {} times', item.attempt)
}

function pickNonEmptyLine(text: string, latest: boolean): string {
  if (!latest) {
    let start = 0
    while (start <= text.length) {
      const nl = text.indexOf('\n', start)
      const end = nl < 0 ? text.length : nl
      const trimmed = text.slice(start, end).trim()
      if (trimmed) return trimmed
      if (nl < 0) break
      start = nl + 1
    }
    return ''
  }
  let end = text.length
  while (end > 0) {
    const nl = text.lastIndexOf('\n', end - 1)
    const start = nl < 0 ? 0 : nl + 1
    const trimmed = text.slice(start, end).trim()
    if (trimmed) return trimmed
    if (nl < 0) break
    end = nl
  }
  return ''
}

export function gist(text: string, latest: boolean, max = 160): string {
  const line = pickNonEmptyLine(text, latest)
  if (!line) return ''
  const plain = line
    .replace(/[#*`_>]/g, '')
    .replace(/\[([^[\]]*)\]\([^)]*\)/g, '$1')
    .trim()
  const chars = Array.from(plain)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : plain
}
