import { type ComponentProps, useEffect, useRef, useState } from 'react'
import { usePanelRef } from 'react-resizable-panels'
import { ResizableHandle, ResizablePanel } from '@/components/ui/resizable'
import { cn } from '@/lib/utils'

export function SplitHandle({ className, ...props }: ComponentProps<typeof ResizableHandle>) {
  return (
    <ResizableHandle
      className={cn(
        'no-drag z-20 w-px bg-border/80 after:w-2',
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

const panes = new Map<string, () => void>()

const SETTLING_MS = 300
const settling = new Map<string, number>()
for (const type of ['pointerdown', 'keydown'] as const) window.addEventListener(type, () => settling.clear(), true)

export function settlePanes(layout: Record<string, number>, meta: { isUserInteraction: boolean }): void {
  if (!meta.isUserInteraction) return
  for (const id of Object.keys(layout)) {
    const commit = panes.get(id)
    if (!commit) continue
    settling.set(id, performance.now() + SETTLING_MS)
    commit()
  }
}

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
  const laid = useRef(0)
  const handlers = useRef({ onSize, onClose })
  handlers.current = { onSize, onClose }
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        if (ref.current?.isCollapsed()) ref.current.resize(start)
      } catch {}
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
