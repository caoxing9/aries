// A page as the NSH app draws one (`page_column`, `page_title` in
// `src/ui/kit/controls.rs`): a centred column 820 wide with its padding, the
// title in 22 pt semibold with its buttons on the right, a line under it
// saying what is on the page, and what scrolls under that; its cards
// (`card()`), its badges (`badge()`, shadcn's variants for Sophon's tones)
// and the small label over a group (`section_label`).

import type { ComponentProps, ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

export function NshPage({
  title,
  actions,
  about,
  children,
  className,
}: {
  title: ReactNode
  actions?: ReactNode
  about?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className={cn('mx-auto flex w-full max-w-[820px] flex-col gap-6 px-6 pt-4 pb-8', className)}>
          <header className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h1 className="min-w-0 flex-1 text-[22px] leading-tight font-semibold">{title}</h1>
              {actions}
            </div>
            {about && <p className="text-[14px] leading-[1.45] text-muted-foreground">{about}</p>}
          </header>
          {children}
        </div>
      </div>
    </div>
  )
}

export function NshCard({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm', className)} {...props} />
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('text-[12px] font-medium text-muted-foreground', className)}>{children}</div>
}

export type Tone = 'success' | 'warning' | 'danger' | 'muted' | 'accent'

/** A badge in a tone, as the NSH app's `badge()`: an error destructive, a quiet word secondary, a warning outlined, the rest the primary. */
export function ToneBadge({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  const variant = tone === 'danger' ? 'destructive' : tone === 'muted' ? 'secondary' : tone === 'warning' ? 'outline' : 'default'
  return (
    <Badge variant={variant} className={cn('h-5 px-2 text-[11.5px]', className)}>
      {children}
    </Badge>
  )
}

/** Text in a tone. */
export const toneText = (tone: Tone): string =>
  tone === 'danger' ? 'text-destructive' : tone === 'warning' ? 'text-warning' : tone === 'success' ? 'text-success' : tone === 'accent' ? 'text-primary' : 'text-muted-foreground'
