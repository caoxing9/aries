import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import type { Item } from '@/lib/timeline'
import { cn } from '@/lib/utils'
import { oneLine } from './lib'

/** Ticks shown down the rail at most; a longer conversation's are spread over it. */
const TICKS = 28

interface Prompt {
  row: number
  text: string
}

/**
 * The user's prompts down the conversation's right edge, as T3 Code's
 * rail: a tick each (longer for a longer message); under the pointer, the
 * outline of them all; a press goes to one.
 */
export function Outline({ items, scroller }: { items: Item[]; scroller: RefObject<HTMLDivElement | null> }) {
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState(-1)
  // Put away a moment after the pointer leaves: a pass over the edge does not close it.
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelClose = () => {
    if (closing.current) clearTimeout(closing.current)
    closing.current = null
  }
  useEffect(() => cancelClose, [])
  const prompts = useMemo<Prompt[]>(
    () => items.flatMap((item, row) => (item.kind === 'user' && item.text.trim() ? [{ row, text: item.text }] : [])),
    [items],
  )
  if (prompts.length < 2) return null

  const rowEl = (row: number) => scroller.current?.querySelector<HTMLElement>(`[data-row="${row}"]`)
  const go = (row: number) => {
    const el = rowEl(row)
    const root = scroller.current
    if (!el || !root) return
    root.scrollTo({ top: el.offsetTop - 16, behavior: 'smooth' })
    setOpen(false)
  }
  // The prompt at or above the top of what shows.
  const whereNow = () => {
    const root = scroller.current
    if (!root) return
    let at = -1
    for (const p of prompts) {
      const el = rowEl(p.row)
      if (el && el.offsetTop <= root.scrollTop + root.clientHeight / 3) at = p.row
    }
    setCurrent(at)
  }
  const step = Math.max(1, Math.ceil(prompts.length / TICKS))
  const ticks = prompts.filter((_, i) => i % step === 0)

  return (
    <div
      className="absolute top-1/2 right-2 z-10 -translate-y-1/2"
      onMouseEnter={() => {
        cancelClose()
        if (!open) whereNow()
        setOpen(true)
      }}
      onMouseLeave={() => {
        cancelClose()
        closing.current = setTimeout(() => setOpen(false), 180)
      }}
      data-testid="outline"
      data-find-skip
    >
      <button
        type="button"
        aria-label="Outline of your prompts"
        onFocus={() => {
          whereNow()
          setOpen(true)
        }}
        className="flex flex-col items-end gap-[5px] rounded-md px-1.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {ticks.map((p) => (
          <span
            key={p.row}
            className={cn('block h-[2px] rounded-full transition-colors', p.row === current ? 'bg-primary' : 'bg-foreground/20')}
            style={{ width: 8 + Math.min(12, Math.round(p.text.length / 24)) }}
          />
        ))}
      </button>
      {open && (
        // Its padding, not a margin, between it and the rail: the pointer stays inside on the way over.
        <div className="absolute top-1/2 right-full w-80 -translate-y-1/2 pr-1.5">
          <div className="rounded-xl border bg-popover p-1 shadow-xl">
            <div className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Your prompts · {prompts.length}
            </div>
            <div className="scroll-thin max-h-[56vh] overflow-y-auto">
              {prompts.map((p, i) => (
                <button
                  key={p.row}
                  type="button"
                  onClick={() => go(p.row)}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] leading-snug hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                    p.row === current && 'bg-accent/60',
                  )}
                >
                  <span className="w-5 shrink-0 pt-px text-right text-[11px] text-muted-foreground tabular-nums">{i + 1}</span>
                  <span className="line-clamp-2 min-w-0 flex-1">{oneLine(p.text, 140)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
