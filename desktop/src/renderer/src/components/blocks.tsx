// The pieces the app's pages and panels are built of, on shadcn/ui: a page
// with its title, cards of rows, switches, fields, segmented choices,
// dialogs and the empty, loading and error states. Calm and compact, as
// Claude's settings are.

import { ChevronLeft, CircleAlert, Search, X } from 'lucide-react'
import {
  type ComponentProps,
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t } from '@/i18n'
import { Badge as UIBadge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card as UICard } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Empty as UIEmpty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input as UIInput } from '@/components/ui/input'
import { Kbd } from '@/components/ui/kbd'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner as UISpinner } from '@/components/ui/spinner'
import { Switch as UISwitch } from '@/components/ui/switch'
import { Textarea as UITextarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

/** A page: the window's draggable top, a serif title, and what scrolls under it. */
export function Page({
  title,
  about,
  actions,
  children,
  width = 760,
  className,
  onBack,
}: {
  title: ReactNode
  about?: ReactNode
  actions?: ReactNode
  children: ReactNode
  width?: number
  className?: string
  /** A Back button at the top left, beside the traffic lights when the sidebar is hidden. */
  onBack?: () => void
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="drag flex h-12 shrink-0 items-center pl-[calc(var(--titlebar-inset,0px)+0.75rem)]">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="no-drag flex h-7 items-center gap-1 rounded-md pr-2.5 pl-1.5 text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
            {t('Back')}
          </button>
        )}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className={cn('mx-auto w-full px-8 pb-16', className)} style={{ maxWidth: width + 64 }}>
          <PageTitle title={title} about={about} actions={actions} />
          {children}
        </div>
      </div>
    </div>
  )
}

export function PageTitle({ title, about, actions }: { title: ReactNode; about?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex items-end gap-3 pt-2">
      <div className="min-w-0 flex-1">
        <h1 className="font-serif text-[26px] leading-tight tracking-tight text-foreground/90">{title}</h1>
        {about && <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{about}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5 pb-0.5">{actions}</div>}
    </header>
  )
}

/** A titled group of rows. */
export function Section({
  title,
  about,
  actions,
  children,
  className,
}: {
  title?: ReactNode
  about?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn('mb-7', className)}>
      {(title || actions) && (
        <div className="mb-2 flex items-end gap-2 px-0.5">
          <div className="min-w-0 flex-1">
            {title && <h2 className="text-[13px] font-semibold text-foreground/90">{title}</h2>}
            {about && <p className="mt-0.5 text-[12.5px] text-muted-foreground">{about}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  )
}

/** A card of rows: shadcn's card, without its own padding. */
export function Card({ className, ...props }: ComponentProps<'div'>) {
  return <UICard className={cn('gap-0 overflow-hidden rounded-xl py-0 shadow-none', className)} {...props} />
}

/** A setting: its name and what it does on the left, its control on the right. */
export function Row({
  title,
  hint,
  children,
  className,
}: {
  title: ReactNode
  hint?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex min-h-[52px] items-center gap-4 px-4 py-3 [&+&]:border-t', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-foreground">{title}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-snug text-muted-foreground">{hint}</div>}
      </div>
      {children !== undefined && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}

export function Switch(props: ComponentProps<typeof UISwitch>) {
  return <UISwitch {...props} />
}

/** One of a few choices, side by side: a single-choice toggle group. */
export function Segmented<T extends string | number | boolean | null>({
  value,
  options,
  onChange,
  className,
}: {
  value: T
  options: { id: T; label: ReactNode; title?: string; disabled?: boolean }[]
  onChange: (id: T) => void
  className?: string
}) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      value={String(value)}
      // A press on the chosen one says nothing: one is always chosen.
      onValueChange={(id) => {
        const option = options.find((o) => String(o.id) === id)
        if (option) onChange(option.id)
      }}
      className={cn('h-7 bg-muted p-0.5 shadow-none *:data-[slot=toggle-group-item]:h-6', className)}
    >
      {options.map((o) => (
        <ToggleGroupItem
          key={String(o.id)}
          value={String(o.id)}
          title={o.title}
          disabled={o.disabled}
          className="border-0 px-2.5 text-[12px] text-muted-foreground data-[spacing=0]:rounded-[4px] data-[spacing=0]:first:rounded-[4px] data-[spacing=0]:last:rounded-[4px] data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-xs [&_svg]:size-3.5"
        >
          {o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

export const inputClass =
  'h-8 w-full rounded-md border bg-background px-2.5 text-[13px] outline-none placeholder:text-muted-foreground/70 focus:border-ring/50 focus:ring-2 focus:ring-ring/25 disabled:opacity-50'

export function Input({ className, ...props }: ComponentProps<typeof UIInput>) {
  return <UIInput spellCheck={false} className={className} {...props} />
}

export function Textarea({ className, ...props }: ComponentProps<typeof UITextarea>) {
  return <UITextarea className={cn('min-h-20 resize-y text-[13px] leading-relaxed', className)} {...props} />
}

/** A search box: the glass, what is typed, and a cross to clear it. */
export const SearchField = forwardRef<
  HTMLInputElement,
  {
    value: string
    onChange: (value: string) => void
    placeholder: string
    autoFocus?: boolean
    onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void
    className?: string
    large?: boolean
  }
>(function SearchField({ value, onChange, placeholder, autoFocus, onKeyDown, className, large }, ref) {
  return (
    <div className={cn('relative', className)}>
      <Search
        className={cn(
          'pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground',
          large ? 'size-4' : 'size-3.5',
        )}
      />
      <UIInput
        ref={ref}
        value={value}
        autoFocus={autoFocus}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault()
            e.stopPropagation()
            onChange('')
          }
          onKeyDown?.(e)
        }}
        placeholder={placeholder}
        className={cn(large ? 'h-10 rounded-lg pr-8 pl-9 text-[14px]' : 'pr-8 pl-8')}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear"
          onClick={() => onChange('')}
          className="absolute top-1/2 right-2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  )
})

/** Loading: Aries's mark, cast small, in the accent (a colour in `className` overrides it). */
export function Spinner({ className }: { className?: string }) {
  return <UISpinner className={cn('size-5', className)} />
}

/** Rows standing in for what is loading. */
export function Loading({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-2', className)} aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-11 rounded-lg" style={{ opacity: 1 - i * 0.22 }} />
      ))}
    </div>
  )
}

export function Empty({
  icon,
  title,
  children,
  className,
}: {
  icon?: ReactNode
  title: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <UIEmpty className={cn('gap-3 rounded-xl border border-dashed px-6 py-10', className)}>
      <EmptyHeader className="gap-1.5">
        {icon && <EmptyMedia variant="icon">{icon}</EmptyMedia>}
        <EmptyTitle className="text-[13.5px] font-normal text-foreground/80">{title}</EmptyTitle>
        {children && <EmptyDescription className="text-[12.5px]">{children}</EmptyDescription>}
      </EmptyHeader>
    </UIEmpty>
  )
}

export function ErrorLine({
  message,
  onRetry,
  className,
}: {
  message: string
  onRetry?: () => void
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-[12.5px]',
        className,
      )}
    >
      <CircleAlert className="size-4 shrink-0 text-destructive" />
      <span className="selectable min-w-0 flex-1 break-words">{message}</span>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  )
}

export function Badge({
  children,
  tone = 'muted',
  className,
}: {
  children: ReactNode
  tone?: 'muted' | 'success' | 'warning' | 'danger' | 'primary'
  className?: string
}) {
  return (
    <UIBadge
      variant="secondary"
      className={cn(
        'h-5 rounded-full border-transparent px-2 text-[11px]',
        tone === 'muted' && 'bg-muted text-muted-foreground',
        tone === 'success' && 'bg-success/12 text-success',
        tone === 'warning' && 'bg-warning/14 text-warning',
        tone === 'danger' && 'bg-destructive/10 text-destructive',
        tone === 'primary' && 'bg-primary/10 text-primary',
        className,
      )}
    >
      {children}
    </UIBadge>
  )
}

export function Dot({
  tone,
  className,
}: {
  tone: 'muted' | 'success' | 'warning' | 'danger' | 'primary'
  className?: string
}) {
  return (
    <span
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        tone === 'muted' && 'bg-muted-foreground/40',
        tone === 'success' && 'bg-success',
        tone === 'warning' && 'bg-warning',
        tone === 'danger' && 'bg-destructive',
        tone === 'primary' && 'bg-primary',
        className,
      )}
    />
  )
}

/** A dialog with a title, what it says, and its own buttons at the foot. */
export function Modal({
  open,
  onOpenChange,
  title,
  about,
  children,
  footer,
  width = 460,
  className,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  about?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  width?: number
  className?: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className={cn('flex max-h-[76vh] flex-col gap-0 p-0 sm:max-w-none', className)}
        style={{ width: `min(${width}px, calc(100vw - 48px))` }}
      >
        <DialogHeader className="gap-1.5 px-6 pt-5">
          <DialogTitle className="text-[15px] leading-snug">{title}</DialogTitle>
          <DialogDescription className={about ? 'text-[13px] leading-relaxed' : 'sr-only'}>
            {about ?? title}
          </DialogDescription>
        </DialogHeader>
        {children ? (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-1">{children}</div>
        ) : (
          <div className="h-1" />
        )}
        {footer && <DialogFooter className="px-6 pt-5 pb-5 [&_button]:rounded-lg">{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  )
}

/** Asks before something that cannot be taken back. */
export function Confirm({
  open,
  onOpenChange,
  title,
  about,
  confirm,
  destructive = true,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  about?: ReactNode
  confirm: string
  destructive?: boolean
  onConfirm: () => void
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={about}
      confirm={confirm}
      destructive={destructive}
      onConfirm={onConfirm}
    />
  )
}

/** A keyboard shortcut as macOS writes it, in small caps keys. */
export function Keys({ keys, className }: { keys: string; className?: string }) {
  return <Kbd className={cn('font-sans text-[11.5px] tracking-wider', className)}>{keys}</Kbd>
}

/**
 * Arrow keys over a list: which row is active, moved by ↑ ↓ (and Home /
 * End), Enter takes it. The active row scrolls into view.
 */
export function useListNav<T>(items: T[], onPick: (item: T) => void) {
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setActive((a) => Math.min(Math.max(0, a), Math.max(0, items.length - 1)))
  }, [items.length])
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active])
  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
        e.preventDefault()
        setActive((a) => (items.length ? (a + 1) % items.length : 0))
      } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
        e.preventDefault()
        setActive((a) => (items.length ? (a - 1 + items.length) % items.length : 0))
      } else if (e.key === 'Home' && e.metaKey) {
        setActive(0)
      } else if (e.key === 'End' && e.metaKey) {
        setActive(Math.max(0, items.length - 1))
      } else if (e.key === 'Enter') {
        const item = items[active]
        if (item !== undefined) {
          e.preventDefault()
          onPick(item)
        }
      }
    },
    [items, active, onPick],
  )
  return { active, setActive, onKeyDown, listRef }
}
