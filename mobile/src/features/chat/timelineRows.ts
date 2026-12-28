import { type Row, rowKey, sameSlice, sameTurnMeta } from '@aries/core/fold'
import type { Item } from '@aries/core/timeline'

export interface TimelineRowEntry {
  key: string
  row: Row
  item?: Item
  streaming: boolean
  isLast: boolean
  liveRevision?: string
}

export const rowEntryKey = (entry: TimelineRowEntry): string => entry.key

export function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameRow(a: Row, b: Row): boolean {
  if (a.kind === 'live' || b.kind === 'live') return false
  if (a === b) return true
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'time':
      return a.at === (b as Extract<Row, { kind: 'time' }>).at
    case 'thought': {
      const nb = b as Extract<Row, { kind: 'thought' }>
      return a.id === nb.id && a.start === nb.start && a.end === nb.end && a.open === nb.open && a.live === nb.live
    }
    case 'turn-meta': {
      const nb = b as Extract<Row, { kind: 'turn-meta' }>
      return a.position === nb.position && sameTurnMeta(a.meta, nb.meta)
    }
    case 'group':
    case 'work': {
      const nb = b as Extract<Row, { kind: 'group' | 'work' }>
      const pg = a.group
      const ng = nb.group
      return pg.id === ng.id && pg.start === ng.start && pg.end === ng.end && pg.live === ng.live && pg.open === ng.open
    }
    case 'orch': {
      const nb = b as Extract<Row, { kind: 'orch' }>
      return (
        a.id === nb.id &&
        a.start === nb.start &&
        a.end === nb.end &&
        a.live === nb.live &&
        a.open === nb.open &&
        a.workerCount === nb.workerCount &&
        a.problemCount === nb.problemCount
      )
    }
    case 'subagents': {
      const nb = b as Extract<Row, { kind: 'subagents' }>
      return (
        a.id === nb.id &&
        a.open === nb.open &&
        a.start === nb.start &&
        a.end === nb.end &&
        sameNumbers(a.deliveries, nb.deliveries) &&
        sameNumbers(a.orchToolIndices, nb.orchToolIndices) &&
        sameNumbers(a.nativeToolIndices, nb.nativeToolIndices)
      )
    }
    case 'changes':
    case 'made':
    case 'artifacts': {
      const nb = b as Extract<Row, { kind: 'changes' | 'made' | 'artifacts' }>
      return a.id === nb.id && a.start === nb.start && a.end === nb.end
    }
    case 'item': {
      const nb = b as Extract<Row, { kind: 'item' }>
      return (
        a.index === nb.index &&
        a.grouped === nb.grouped &&
        a.turnEnd === nb.turnEnd &&
        sameTurnMeta(a.turnMeta, nb.turnMeta)
      )
    }
  }
}

function rowSliceUnchanged(row: Row, prevItems: readonly Item[], items: readonly Item[]): boolean {
  if (row.kind === 'live') return false
  if (row.kind === 'turn-meta' && row.meta.live) return false
  if (prevItems === items) return true
  switch (row.kind) {
    case 'time':
    case 'thought':
      return true
    case 'turn-meta':
      return sameSlice(prevItems, items, row.meta.start, row.meta.end)
    case 'group':
    case 'work':
      return sameSlice(prevItems, items, row.group.start, row.group.end)
    case 'orch':
    case 'subagents':
    case 'changes':
    case 'made':
    case 'artifacts':
      return sameSlice(prevItems, items, row.start, row.end)
    case 'item':
      return !row.turnMeta || sameSlice(prevItems, items, row.turnMeta.start, row.turnMeta.end)
  }
}

export function stabilizeTimelineRows(
  prevByKey: Map<string, TimelineRowEntry>,
  prevItems: readonly Item[],
  rows: readonly Row[],
  items: readonly Item[],
  running: boolean,
  liveRevision?: string,
): { entries: TimelineRowEntry[]; byKey: Map<string, TimelineRowEntry> } {
  const byKey = new Map<string, TimelineRowEntry>()
  const entries: TimelineRowEntry[] = []
  const lastIndex = items.length - 1
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const key = rowKey(row)
    const item = row.kind === 'item' ? items[row.index] : undefined
    const isLast = row.kind === 'item' && row.index === lastIndex
    const streaming = running && isLast
    const prev = prevByKey.get(key)
    if (
      prev &&
      prev.streaming === streaming &&
      prev.isLast === isLast &&
      prev.item === item &&
      sameRow(prev.row, row) &&
      rowSliceUnchanged(row, prevItems, items)
    ) {
      entries.push(prev)
      byKey.set(key, prev)
    } else {
      const isLive = row.kind === 'live' || (row.kind === 'turn-meta' && row.meta.live)
      const next: TimelineRowEntry =
        isLive && liveRevision !== undefined
          ? { key, row, item, streaming, isLast, liveRevision }
          : { key, row, item, streaming, isLast }
      entries.push(next)
      byKey.set(key, next)
    }
  }
  return { entries, byKey }
}
