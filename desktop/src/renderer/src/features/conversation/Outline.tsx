import { useCallback, useMemo, useRef, useState } from 'react'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { goToRow } from '../timeline/store'
import { splitNotes, splitQuotes } from '@aries/core/text'

const MOST = 60
const NO_ITEMS: Item[] = []

type HumanUserItem = Extract<Item, { kind: 'user' }>

interface TurnEntry {
  index: number
  item: HumanUserItem
  message: string
}

const firstLineCache = new WeakMap<Item, string>()

function firstLine(text: string): string {
  const [notes, afterNotes] = splitNotes(text)
  const [quotes, body] = splitQuotes(afterNotes)
  const first = body.split('\n')[0]?.trim()
  if (first) return first
  const q = quotes[0]
  if (q) return `${q.source}: ${q.text}`.split('\n')[0] ?? ''
  const n = notes[0]
  return (n ? n.comment || n.quote : '').split('\n')[0] ?? ''
}

function cachedFirstLine(item: HumanUserItem): string {
  const hit = firstLineCache.get(item)
  if (hit !== undefined) return hit
  const computed = firstLine(item.text)
  firstLineCache.set(item, computed)
  return computed
}

function replyPreviewFor(items: Item[], turnIndex: number): string {
  let reply = ''
  for (let i = turnIndex + 1; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'user' && it.source !== 'orchestration') break
    if (it.kind === 'assistant') {
      let head = it.text.length > 800 ? it.text.slice(0, 800) : it.text
      if (head.length === 800) {
        const code = head.charCodeAt(799)
        if (code >= 0xd800 && code <= 0xdbff) head = head.slice(0, 799)
      }
      const plain = Array.from(head.replace(/[#*`>]/g, ''))
        .slice(0, 220)
        .join('')
      const cleaned = plain.split(/\s+/).filter(Boolean).join(' ')
      if (cleaned) reply = cleaned
    }
  }
  return reply
}

function extractTurns(items: Item[], prev: TurnEntry[]): TurnEntry[] {
  const next: TurnEntry[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'user' && it.source !== 'orchestration') {
      next.push({ index: i, item: it, message: cachedFirstLine(it) })
    }
  }
  if (
    next.length === prev.length &&
    next.every((entry, idx) => entry.index === prev[idx].index && entry.item === prev[idx].item)
  ) {
    return prev
  }
  return next
}

function TurnTooltip({
  agentId,
  items,
  turnIndex,
  message,
}: {
  agentId: string
  items?: Item[]
  turnIndex: number
  message: string
}) {
  const storeItems = useApp((s) => (items === undefined ? s.timelines[agentId]?.items : undefined))
  const activeItems = items ?? storeItems ?? NO_ITEMS
  const reply = useMemo(() => replyPreviewFor(activeItems, turnIndex), [activeItems, turnIndex])
  return (
    <div className="pointer-events-none absolute top-[-14px] left-[30px] flex w-[320px] flex-col gap-1 rounded-xl border bg-popover/95 p-3 shadow-lg backdrop-blur">
      <span className="truncate text-[14px] font-semibold text-foreground">{message}</span>
      {reply && (
        <span
          className="text-[12px] leading-[18px] text-muted-foreground"
          style={{
            display: '-webkit-box',
            WebkitLineClamp: 3,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {reply}
        </span>
      )}
    </div>
  )
}

export function TurnRail({ agentId, items }: { agentId: string; items?: Item[] }) {
  const prevRef = useRef<TurnEntry[]>([])
  const selectTurns = useCallback(
    (s: ReturnType<typeof useApp.getState>) => {
      if (items !== undefined) return prevRef.current
      const next = extractTurns(s.timelines[agentId]?.items ?? NO_ITEMS, prevRef.current)
      prevRef.current = next
      return next
    },
    [agentId, items],
  )
  const storeList = useApp(selectTurns)
  const list = useMemo(
    () => (items !== undefined ? extractTurns(items, prevRef.current) : storeList),
    [items, storeList],
  )
  const [over, setOver] = useState<number | null>(null)
  if (list.length < 2) return null
  return (
    <div
      className="pointer-events-none absolute inset-y-0 left-1 z-10 flex flex-col justify-center"
      data-testid="turn-rail"
    >
      <div className="pointer-events-auto flex flex-col items-start">
        {list.slice(-MOST).map((turn) => {
          const width = 8 + Math.min(Array.from(turn.message).length, 40) * 0.35
          const on = over === turn.index
          return (
            <div
              key={turn.index}
              className="relative"
              onMouseEnter={() => setOver(turn.index)}
              onMouseLeave={() => setOver((o) => (o === turn.index ? null : o))}
            >
              <button
                type="button"
                aria-label={turn.message}
                onClick={() => goToRow(agentId, turn.index)}
                className="flex h-[9px] w-[26px] items-center"
              >
                <span
                  className={cn('h-0.5 rounded-[1px] transition-colors', on ? 'bg-foreground' : 'bg-foreground/12')}
                  style={{ width }}
                />
              </button>
              {on && <TurnTooltip agentId={agentId} items={items} turnIndex={turn.index} message={turn.message} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
