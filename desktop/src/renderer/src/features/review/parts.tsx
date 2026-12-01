// Small pieces the review's views share, as the NSH app draws them.

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** `+12 −3` in the code font, green and red. */
export function Stat({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  return (
    <span className={cn('flex shrink-0 items-center gap-1.5 font-mono text-[12px] tabular-nums', className)}>
      <span className="text-success">+{additions}</span>
      <span className="text-destructive">−{deletions}</span>
    </span>
  )
}

/** An empty page's message, centered: a glyph on a soft disc, a title and a line under it (`explorer.rs` `empty_state`). */
export function EmptyState({ icon, title, detail, children }: { icon: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-12 text-center">
      <span className="mb-1 flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground [&>svg]:size-5">{icon}</span>
      <p className="text-[14px] font-semibold text-foreground">{title}</p>
      {detail && <p className="text-[12px] leading-[19px] text-muted-foreground">{detail}</p>}
      {children}
    </div>
  )
}

/** A page still loading: a spinner where its content will be. */
export function Spinner({ className }: { className?: string }) {
  return (
    <span
      role="status"
      className={cn('size-7 animate-spin rounded-full border-[2.5px] border-muted-foreground/25 border-t-muted-foreground', className)}
    />
  )
}

/** Two choices side by side, the one picked raised (the NSH app's `segmented`). */
export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex h-8 items-center rounded-lg bg-muted p-0.5" role="radiogroup">
      {options.map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          onClick={() => onChange(id)}
          className={cn(
            'flex h-7 items-center rounded-md px-2.5 text-[14px] text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
            value === id && 'bg-background font-medium text-foreground shadow-xs',
          )}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
