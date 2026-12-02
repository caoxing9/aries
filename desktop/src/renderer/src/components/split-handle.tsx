import { type ComponentProps, useEffect, useRef, useState } from 'react'
import { usePanelRef } from 'react-resizable-panels'
import { ResizableHandle, ResizablePanel } from '@/components/ui/resizable'
import { cn } from '@/lib/utils'

/**
 * The edge between two panes, as Claude's: a hairline, the resize cursor
 * over a 16px grab area (`resizeTargetMinimumSize`), and, as soon as pointed at or while dragged
 * (or focused from the keyboard), a 3px line of the accent color the whole
 * length of the edge. The keyboard's arrows move it when focused, a
 * double-click resets it.
 */
export function SplitHandle({ className, ...props }: ComponentProps<typeof ResizableHandle>) {
  return (
    <ResizableHandle
      className={cn(
        // The line between the panes is the handle itself (the panes have no border of their own).
        'no-drag z-20 w-px bg-border/80 after:w-2',
        // The accent line over it: it shows almost at once on a hover (a pointer only passing across leaves nothing), at once on a drag, and fades out.
        "before:pointer-events-none before:absolute before:inset-y-0 before:left-1/2 before:w-[3px] before:-translate-x-1/2 before:bg-primary before:opacity-0 before:transition-opacity before:duration-150 before:content-['']",
        'data-[separator=hover]:before:opacity-100 data-[separator=hover]:before:delay-75 data-[separator=active]:before:opacity-100 data-[separator=active]:before:delay-0 focus-visible:ring-0 focus-visible:before:opacity-100',
        'aria-[orientation=horizontal]:h-px aria-[orientation=horizontal]:after:h-2',
        'aria-[orientation=horizontal]:before:inset-x-0 aria-[orientation=horizontal]:before:inset-y-auto aria-[orientation=horizontal]:before:top-1/2 aria-[orientation=horizontal]:before:left-0 aria-[orientation=horizontal]:before:h-[3px] aria-[orientation=horizontal]:before:w-full aria-[orientation=horizontal]:before:translate-x-0 aria-[orientation=horizontal]:before:-translate-y-1/2',
        className,
      )}
      {...props}
    />
  )
}

/** The open panes, by id: each hands on its size when asked. */
const panes = new Map<string, () => void>()

const SETTLING_MS = 300
/** The panes just settled, till when what they are laid out at is still kept. */
const settling = new Map<string, number>()
// The next drag or key is one of its own.
for (const type of ['pointerdown', 'keydown'] as const) window.addEventListener(type, () => settling.clear(), true)

/**
 * A group's `onLayoutChanged`: once a drag or a key is let go, the panes of
 * that group keep their new sizes (not on every move of the pointer). The
 * pointer's last move can be laid out just after this is called: what comes
 * in the moment after is kept too.
 */
export function settlePanes(layout: Record<string, number>, meta: { isUserInteraction: boolean }): void {
  if (!meta.isUserInteraction) return
  for (const id of Object.keys(layout)) {
    const commit = panes.get(id)
    if (!commit) continue
    settling.set(id, performance.now() + SETTLING_MS)
    commit()
  }
}

/**
 * A pane of a resizable group: it opens at `size` (read once as it opens:
 * given anew while dragged, the drag would stop), even when its group
 * remembers it folded; its new size is handed on when a drag or a key ends
 * (`onSize`, its group's `onLayoutChanged` being `settlePanes`), and dragged
 * shut it closes (`onClose`) keeping the size it had before that drag, to
 * open at again. A pane only just added reports nothing before its first
 * layout: that closes nothing.
 */
export function OpenPane({
  id,
  size,
  onSize,
  onClose,
  ...props
}: Omit<ComponentProps<typeof ResizablePanel>, 'onResize' | 'id'> & {
  id: string
  size: number
  onSize: (size: number) => void
  onClose: () => void
}) {
  const [start] = useState(size)
  const ref = usePanelRef()
  // Its size as last laid out (what the group's layout and `getSize` say lags behind it).
  const laid = useRef(0)
  const handlers = useRef({ onSize, onClose })
  handlers.current = { onSize, onClose }
  useEffect(() => {
    // After its group has taken it in (the group's own effects run after this one's).
    const frame = requestAnimationFrame(() => {
      try {
        if (ref.current?.isCollapsed()) ref.current.resize(start)
      } catch {
        // Not laid out yet: it opens at its default size.
      }
    })
    panes.set(id, () => {
      if (laid.current >= 1) handlers.current.onSize(Math.round(laid.current))
    })
    return () => {
      cancelAnimationFrame(frame)
      panes.delete(id)
    }
  }, [id, ref, start])
  return (
    <ResizablePanel
      id={id}
      panelRef={ref}
      defaultSize={start}
      onResize={(next, _id, before) => {
        laid.current = next.inPixels
        if (next.inPixels >= 1 && performance.now() < (settling.get(id) ?? 0))
          handlers.current.onSize(Math.round(next.inPixels))
        if (next.inPixels < 1 && before !== undefined && before.inPixels >= 1) handlers.current.onClose()
      }}
      {...props}
    />
  )
}
