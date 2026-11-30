// Pieces the explorer's Artifacts and Browser pages share, drawn as the
// NSH app's kit draws them (`empty_state`, `icon_btn`).

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** An empty page's message, centred: a glyph on a soft disc, a title and a line under it. */
export function PageEmpty({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-12 text-center">
      <div className="mb-1 flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5">{icon}</div>
      <p className="text-[14px] font-semibold text-foreground">{title}</p>
      <p className="text-[12px] leading-[19px] text-muted-foreground">{detail}</p>
    </div>
  )
}

/** A ghost icon button: 28 points, its glyph muted (NSH's `icon_btn` small). */
export function IconButton({
  label,
  onClick,
  disabled,
  className,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none [&_svg]:size-4',
        'hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40 disabled:text-muted-foreground/45 disabled:hover:bg-transparent',
        className,
      )}
    >
      {children}
    </button>
  )
}
