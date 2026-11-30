import { type PointerEvent, useRef } from 'react'
import { cn } from '@/lib/utils'

/**
 * A drag handle on a panel's edge. `onResize` gets the size the drag would
 * give, from the size at its start; `invert` for a handle on the left or top
 * of what it sizes.
 */
export function ResizeHandle({
  axis,
  size,
  onResize,
  min,
  max,
  invert = false,
  className,
}: {
  axis: 'x' | 'y'
  size: number
  onResize: (size: number) => void
  min: number
  max: number
  invert?: boolean
  className?: string
}) {
  const start = useRef<{ at: number; size: number } | null>(null)
  const down = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = { at: axis === 'x' ? e.clientX : e.clientY, size }
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return
    const delta = (axis === 'x' ? e.clientX : e.clientY) - start.current.at
    onResize(Math.max(min, Math.min(max, start.current.size + (invert ? -delta : delta))))
  }
  return (
    <div
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => (start.current = null)}
      className={cn(
        'no-drag absolute z-20 bg-transparent transition-colors hover:bg-ring/30 active:bg-ring/50',
        axis === 'x' ? 'top-0 bottom-0 w-1 cursor-col-resize' : 'right-0 left-0 h-1 cursor-row-resize',
        className,
      )}
    />
  )
}
