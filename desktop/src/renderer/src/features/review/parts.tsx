// Small pieces the review's views share.

import { Columns2, Rows2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Spinner as UISpinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { updateSettings, useSettings } from '@/store/settings'

export function Stat({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  return (
    <span className={cn('flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] tabular-nums', className)}>
      <span className="text-success">+{additions}</span>
      <span className="text-destructive">−{deletions}</span>
    </span>
  )
}

export function EmptyState({ icon, title, detail, children }: { icon: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return (
    <Empty className="flex-1 gap-3 border-0 px-8 pb-12">
      <EmptyHeader className="gap-1.5">
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle className="text-[13.5px]">{title}</EmptyTitle>
        {detail && <EmptyDescription className="max-w-64 text-[12.5px]">{detail}</EmptyDescription>}
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <UISpinner className={cn('size-5 text-muted-foreground', className)} />
}

/** Unified or split, as the settings say: a setting of the app, not of one diff. */
export function LayoutToggle() {
  const layout = useSettings((s) => s.diffLayout)
  return (
    <div className="flex h-7 items-center rounded-md bg-muted p-0.5">
      {(
        [
          ['unified', 'Unified', <Rows2 key="u" />],
          ['split', 'Split', <Columns2 key="s" />],
        ] as const
      ).map(([id, label, icon]) => (
        <button
          key={id}
          type="button"
          title={label}
          aria-pressed={layout === id}
          onClick={() => updateSettings({ diffLayout: id })}
          className={cn(
            'flex h-6 items-center gap-1 rounded-[5px] px-1.5 text-[12px] text-muted-foreground outline-none [&_svg]:size-3.5',
            'hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
            layout === id && 'bg-background text-foreground shadow-xs',
          )}
        >
          {icon}
        </button>
      ))}
    </div>
  )
}

