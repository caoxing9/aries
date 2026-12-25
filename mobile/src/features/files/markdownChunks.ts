export const MARKDOWN_CHUNK_CHARS = 16_000

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/
const HEADING_RE = /^[ ]{0,3}#{1,6}[ \t]/

function fenceCloseMatch(line: string, char: string, length: number): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i++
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

export function markdownChunks(text: string, maxChars = MARKDOWN_CHUNK_CHARS): string[] {
  if (!text) return []
  if (text.length <= maxChars) return [text]

  const lines = text.split('\n')
  const blocks: string[] = []
  let current: string[] = []
  let fenceChar: string | null = null
  let fenceLen = 0
  let inTable = false

  const flushBlock = () => {
    if (!current.length) return
    blocks.push(current.join('\n'))
    current = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (fenceChar !== null) {
      current.push(line)
      if (fenceCloseMatch(line, fenceChar, fenceLen)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }

    const fence = FENCE_OPEN.exec(line)
    if (fence) {
      inTable = false
      fenceChar = fence[1][0]
      fenceLen = fence[1].length
      current.push(line)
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
  return chunks
}
