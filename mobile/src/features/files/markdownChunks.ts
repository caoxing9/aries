export const MARKDOWN_CHUNK_CHARS = 40_000

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^[ ]{0,3}#{1,6}[ \t]/
const FOOTNOTE_DEF_START = /^[ ]{0,3}\[\^([^\s[\]]+)\]:(.*)$/
const REF_DEF_START = /^[ ]{0,3}\[([^[\]]+)\]:[ \t]*(.*)$/
const REF_DEST_LINE =
  /^[ ]{0,3}(?:<[^<>\n]*>|\S+)(?:[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?[ \t]*$/
const REF_DEST_WITH_TITLE =
  /^[ ]{0,3}(?:<[^<>\n]*>|\S+)[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))[ \t]*$/
const REF_TITLE_LINE = /^[ ]{0,3}(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))[ \t]*$/
const INDENTED_LINE = /^(?:[ ]{2,}|\t)/
const BRACKET_TOKEN_RE = /\[([^[\]\n]+)\]/g

interface Fence {
  char: string
  length: number
}

function fenceOpenMatch(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2]
  const char = marker[0]
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length }
}

function fenceCloseMatch(line: string, char: string, length: number): boolean {
  let i = 0
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++
  let run = 0
  while (i < line.length && line[i] === char) {
    run++
    i++
  }
  if (run < length) return false
  while (i < line.length) {
    if (line[i] !== ' ' && line[i] !== '\t' && line[i] !== '\r') return false
    i++
  }
  return true
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.startsWith('|') || (trimmed.includes('|') && /^[:|\-\s]+$/.test(trimmed))
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function matchFootnoteDef(lines: string[], start: number): { key: string; end: number; raw: string } | null {
  const match = FOOTNOTE_DEF_START.exec(lines[start])
  if (!match) return null
  let end = start
  let fnFence: Fence | null = null
  let j = start + 1
  while (j < lines.length) {
    const line = lines[j]
    if (fnFence) {
      end = j
      if (fenceCloseMatch(line, fnFence.char, fnFence.length)) fnFence = null
      j++
      continue
    }
    if (line.trim() === '') {
      let next = j + 1
      while (next < lines.length && lines[next].trim() === '') next++
      if (next < lines.length && INDENTED_LINE.test(lines[next])) {
        end = next
        fnFence = fenceOpenMatch(lines[next])
        j = next + 1
        continue
      }
      break
    }
    if (INDENTED_LINE.test(line)) {
      end = j
      fnFence = fenceOpenMatch(line)
      j++
      continue
    }
    break
  }
  return {
    key: normalizeLabel(match[1]),
    end,
    raw: lines.slice(start, end + 1).join('\n'),
  }
}

function matchRefDef(lines: string[], start: number): { key: string; end: number; raw: string } | null {
  const match = REF_DEF_START.exec(lines[start])
  if (!match) return null
  const rawLabel = match[1]
  if (!rawLabel.trim() || rawLabel.startsWith('^')) return null
  const rest = match[2]
  let end = start
  let hasTitle = false
  if (rest.trim() !== '') {
    if (!REF_DEST_LINE.test(rest)) return null
    hasTitle = REF_DEST_WITH_TITLE.test(rest)
  } else {
    if (start + 1 >= lines.length || !REF_DEST_LINE.test(lines[start + 1])) return null
    end = start + 1
    hasTitle = REF_DEST_WITH_TITLE.test(lines[end])
  }
  if (!hasTitle && end + 1 < lines.length && REF_TITLE_LINE.test(lines[end + 1])) {
    end += 1
  }
  return {
    key: normalizeLabel(rawLabel),
    end,
    raw: lines.slice(start, end + 1).join('\n'),
  }
}

function stripInlineCode(line: string): string {
  if (!line.includes('`')) return line
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i++]
      continue
    }
    let ticks = 0
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const close = line.indexOf('`'.repeat(ticks), i + ticks)
    if (close === -1) {
      out += line.slice(i, i + ticks)
      i += ticks
    } else {
      i = close + ticks
    }
  }
  return out
}

function scanLineReferences(line: string, usedRefs: Set<string>, usedFootnotes: Set<string>): void {
  const cleaned = stripInlineCode(line)
  BRACKET_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BRACKET_TOKEN_RE.exec(cleaned)) !== null) {
    if (match.index > 0 && cleaned[match.index - 1] === '\\') continue
    const inner = match[1]
    const after = cleaned[match.index + match[0].length]
    if (inner.startsWith('^')) {
      const id = normalizeLabel(inner.slice(1))
      if (id && after !== ':') usedFootnotes.add(id)
    } else {
      const id = normalizeLabel(inner)
      if (id && after !== '(' && after !== ':') usedRefs.add(id)
    }
  }
}

function scanChunkRefs(chunk: string): {
  definedRefs: Set<string>
  definedFootnotes: Set<string>
  usedRefs: Set<string>
  usedFootnotes: Set<string>
} {
  const definedRefs = new Set<string>()
  const definedFootnotes = new Set<string>()
  const usedRefs = new Set<string>()
  const usedFootnotes = new Set<string>()
  const lines = chunk.split('\n')
  let fence: Fence | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (fence) {
      if (fenceCloseMatch(line, fence.char, fence.length)) fence = null
      continue
    }
    const opened = fenceOpenMatch(line)
    if (opened) {
      fence = opened
      continue
    }
    const fnDef = matchFootnoteDef(lines, i)
    if (fnDef) {
      definedFootnotes.add(fnDef.key)
      const firstColon = lines[i].indexOf(':')
      if (firstColon >= 0) scanLineReferences(lines[i].slice(firstColon + 1), usedRefs, usedFootnotes)
      let fnFence: Fence | null = null
      for (let k = i + 1; k <= fnDef.end; k++) {
        const sub = lines[k]
        if (fnFence) {
          if (fenceCloseMatch(sub, fnFence.char, fnFence.length)) fnFence = null
          continue
        }
        const subOpen = fenceOpenMatch(sub)
        if (subOpen) {
          fnFence = subOpen
          continue
        }
        scanLineReferences(sub, usedRefs, usedFootnotes)
      }
      i = fnDef.end
      continue
    }
    const refDef = matchRefDef(lines, i)
    if (refDef) {
      definedRefs.add(refDef.key)
      i = refDef.end
      continue
    }
    scanLineReferences(line, usedRefs, usedFootnotes)
  }

  return { definedRefs, definedFootnotes, usedRefs, usedFootnotes }
}

function attachDefinitions(
  chunks: string[],
  refDefs: Map<string, string>,
  footnoteDefs: Map<string, string>,
): string[] {
  if (chunks.length <= 1 || (refDefs.size === 0 && footnoteDefs.size === 0)) return chunks
  return chunks.map((chunk) => {
    const { definedRefs, definedFootnotes, usedRefs, usedFootnotes } = scanChunkRefs(chunk)
    const neededFootnoteKeys = new Set<string>()
    const neededRefKeys = new Set<string>()
    const pendingFootnotes = [...usedFootnotes]

    while (pendingFootnotes.length > 0) {
      const key = pendingFootnotes.pop()!
      if (definedFootnotes.has(key) || neededFootnoteKeys.has(key)) continue
      const def = footnoteDefs.get(key)
      if (!def) continue
      neededFootnoteKeys.add(key)
      const nested = scanChunkRefs(def)
      for (const r of nested.usedRefs) usedRefs.add(r)
      for (const f of nested.usedFootnotes) {
        if (!definedFootnotes.has(f) && !neededFootnoteKeys.has(f)) pendingFootnotes.push(f)
      }
    }

    for (const key of usedRefs) {
      if (!definedRefs.has(key) && refDefs.has(key)) neededRefKeys.add(key)
    }

    if (neededFootnoteKeys.size === 0 && neededRefKeys.size === 0) return chunk

    const sections: string[] = []
    if (neededFootnoteKeys.size > 0) {
      const defs: string[] = []
      for (const [key, raw] of footnoteDefs) {
        if (neededFootnoteKeys.has(key)) defs.push(raw)
      }
      sections.push(defs.join('\n\n'))
    }
    if (neededRefKeys.size > 0) {
      const defs: string[] = []
      for (const [key, raw] of refDefs) {
        if (neededRefKeys.has(key)) defs.push(raw)
      }
      sections.push(defs.join('\n'))
    }

    return `${chunk.trimEnd()}\n\n${sections.join('\n\n')}`
  })
}

export function markdownChunks(text: string, maxChars = MARKDOWN_CHUNK_CHARS): string[] {
  if (!text) return []
  if (text.length <= maxChars) return [text]

  const lines = text.split('\n')
  const blocks: string[] = []
  const refDefs = new Map<string, string>()
  const footnoteDefs = new Map<string, string>()
  let current: string[] = []
  let fence: Fence | null = null
  let inTable = false

  const flushBlock = () => {
    if (!current.length) return
    blocks.push(current.join('\n'))
    current = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (fence) {
      current.push(line)
      if (fenceCloseMatch(line, fence.char, fence.length)) fence = null
      continue
    }

    const opened = fenceOpenMatch(line)
    if (opened) {
      inTable = false
      fence = opened
      current.push(line)
      continue
    }

    const fnDef = matchFootnoteDef(lines, i)
    if (fnDef) {
      inTable = false
      if (!footnoteDefs.has(fnDef.key)) footnoteDefs.set(fnDef.key, fnDef.raw)
      if (current.length > 0) flushBlock()
      for (let k = i; k <= fnDef.end; k++) current.push(lines[k])
      flushBlock()
      i = fnDef.end
      continue
    }

    const refDef = matchRefDef(lines, i)
    if (refDef) {
      inTable = false
      if (!refDefs.has(refDef.key)) refDefs.set(refDef.key, refDef.raw)
      for (let k = i; k <= refDef.end; k++) current.push(lines[k])
      i = refDef.end
      continue
    }

    if (line.trim() === '') {
      inTable = false
      current.push(line)
      flushBlock()
      continue
    }

    if (HEADING_RE.test(line) && current.length > 0) {
      inTable = false
      flushBlock()
      current.push(line)
      continue
    }

    if (isTableLine(line)) {
      inTable = true
      current.push(line)
      continue
    }

    if (inTable) {
      inTable = false
      flushBlock()
    }
    current.push(line)
  }
  flushBlock()

  const chunks: string[] = []
  let acc = ''
  for (const block of blocks) {
    if (!acc) {
      acc = block
      continue
    }
    if (acc.length + 1 + block.length <= maxChars) {
      acc += `\n${block}`
    } else {
      chunks.push(acc)
      acc = block
    }
  }
  if (acc) chunks.push(acc)
  return attachDefinitions(chunks, refDefs, footnoteDefs)
}
