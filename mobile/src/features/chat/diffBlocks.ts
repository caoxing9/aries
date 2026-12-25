import type { DiffLine } from '@aries/core/diff'

export type DiffBlockTone = 'add' | 'del' | 'meta' | 'ctx'

export interface DiffBlock {
  tone: DiffBlockTone
  text: string
}

const MAX_LINES_PER_BLOCK = 40

function toneOf(kind: DiffLine['kind']): DiffBlockTone {
  if (kind === 'add') return 'add'
  if (kind === 'del') return 'del'
  if (kind === 'hunk' || kind === 'meta') return 'meta'
  return 'ctx'
}

export function batchDiffLines(
  list: readonly DiffLine[],
  maxChars: number,
  maxLinesPerBlock = MAX_LINES_PER_BLOCK,
): { blocks: DiffBlock[]; cut: boolean } {
  const blocks: DiffBlock[] = []
  let chars = 0
  let cut = false
  let activeTone: DiffBlockTone | null = null
  let acc: string[] = []

  const flush = () => {
    if (activeTone === null || acc.length === 0) return
    blocks.push({ tone: activeTone, text: acc.join('\n') })
    acc = []
    activeTone = null
  }

  for (let i = 0; i < list.length; i++) {
    const line = list[i]
    chars += line.text.length
    if (chars > maxChars) {
      cut = true
      break
    }
    const tone = toneOf(line.kind)
    if (tone !== activeTone || acc.length >= maxLinesPerBlock) {
      flush()
      activeTone = tone
    }
    acc.push(line.text || ' ')
  }
  flush()
  return { blocks, cut }
}
