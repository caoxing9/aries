// Ticking rows of a list (Import, History): one at a time, every one, or
// with ⇧ every one since the last ticked.

import { Check, Minus } from 'lucide-react'
import { useRef, useState } from 'react'
import { cn } from '@/lib/utils'

export function Tick({
  on,
  onChange,
  label,
  disabled,
}: {
  on: boolean | 'mixed'
  onChange: (on: boolean, range: boolean) => void
  label?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onChange(on !== true, e.shiftKey)
      }}
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[4px] border outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40',
        on ? 'border-primary bg-primary text-primary-foreground' : 'bg-background',
      )}
    >
      {on === true && <Check className="size-3" strokeWidth={3} />}
      {on === 'mixed' && <Minus className="size-3" strokeWidth={3} />}
    </button>
  )
}

/** Which rows are ticked, by id; `order` is the rows as they are shown, which a ⇧ press runs along. */
export function usePicked(order: string[]) {
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const last = useRef<string | null>(null)

  const tick = (ids: string[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  const tickOne = (id: string, on: boolean, range: boolean) => {
    const from = last.current ? order.indexOf(last.current) : -1
    const to = order.indexOf(id)
    if (range && from >= 0 && to >= 0) tick(order.slice(Math.min(from, to), Math.max(from, to) + 1), on)
    else tick([id], on)
    last.current = id
  }
  /** Whether all of `ids` are ticked, none, or some. */
  const state = (ids: string[]): boolean | 'mixed' => {
    const on = ids.filter((id) => picked.has(id)).length
    return on === 0 ? false : on === ids.length ? true : 'mixed'
  }
  return { picked, tick, tickOne, state, clear: () => setPicked(new Set()) }
}
