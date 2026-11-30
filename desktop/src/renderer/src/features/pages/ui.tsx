// The pieces the app's pages are built of: a page with its title, cards of
// rows, switches, fields, segmented choices, dialogs and the empty, loading
// and error states. Calm and compact, as Claude's settings are.

import { CircleAlert, Loader2, Search, X } from 'lucide-react'
import { Dialog as D, Switch as S } from 'radix-ui'
import {
  type ComponentProps,
  forwardRef,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type TextareaHTMLAttributes,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** A page: the window's draggable top, a serif title, and what scrolls under it. */
export function Page({
  title,
  about,
  actions,
  children,
  width = 760,
  className,
}: {
  title: ReactNode
  about?: ReactNode
  actions?: ReactNode
  children: ReactNode
  width?: number
  className?: string
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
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
export function Section({ title, about, actions, children, className }: { title?: ReactNode; about?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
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

export function Card({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('overflow-hidden rounded-xl border bg-card', className)} {...props} />
}

/** A setting: its name and what it does on the left, its control on the right. */
export function Row({ title, hint, children, className }: { title: ReactNode; hint?: ReactNode; children?: ReactNode; className?: string }) {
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

export function Switch({ className, ...props }: ComponentProps<typeof S.Root>) {
  return (
    <S.Root
      className={cn(
        'relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full bg-input transition-colors outline-none',
        'focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40 data-[state=checked]:bg-primary',
        className,
      )}
      {...props}
    >
      <S.Thumb className="block size-[14px] translate-x-[2px] rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-[14px]" />
    </S.Root>
  )
}

/** One of a few choices, side by side. */
export function Segmented<T extends string | number | boolean>({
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
    <div className={cn('inline-flex h-7 items-center rounded-md bg-muted p-0.5', className)} role="radiogroup">
      {options.map((o) => (
        <button
          key={String(o.id)}
          type="button"
          role="radio"
          aria-checked={o.id === value}
          title={o.title}
          disabled={o.disabled}
          onClick={() => onChange(o.id)}
          className={cn(
            'flex h-6 items-center gap-1 rounded-[5px] px-2.5 text-[12px] whitespace-nowrap outline-none disabled:opacity-40 [&_svg]:size-3.5',
            'focus-visible:ring-2 focus-visible:ring-ring/50',
            o.id === value ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export const inputClass =
  'h-8 w-full rounded-md border bg-background px-2.5 text-[13px] outline-none placeholder:text-muted-foreground/70 focus:border-ring/50 focus:ring-2 focus:ring-ring/25 disabled:opacity-50'

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return <input ref={ref} spellCheck={false} className={cn(inputClass, className)} {...props} />
})

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} className={cn(inputClass, 'h-auto min-h-20 resize-y py-2 leading-relaxed', className)} {...props} />
})

/** A search box: the glass, what is typed, and a cross to clear it. */
export const SearchField = forwardRef<
  HTMLInputElement,
  { value: string; onChange: (value: string) => void; placeholder: string; autoFocus?: boolean; onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void; className?: string; large?: boolean }
>(function SearchField({ value, onChange, placeholder, autoFocus, onKeyDown, className, large }, ref) {
  return (
    <div className={cn('relative', className)}>
      <Search className={cn('pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground', large ? 'size-4' : 'size-3.5')} />
      <input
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
        className={cn(inputClass, large ? 'h-10 rounded-lg pr-8 pl-9 text-[14px]' : 'pr-8 pl-8')}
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

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('size-4 animate-spin text-muted-foreground', className)} />
}

/** Rows standing in for what is loading. */
export function Loading({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-2', className)} aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-11 animate-pulse rounded-lg bg-muted/70" style={{ opacity: 1 - i * 0.22 }} />
      ))}
    </div>
  )
}

export function Empty({ icon, title, children, className }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center', className)}>
      {icon && <div className="mb-1 text-muted-foreground/70 [&_svg]:size-6">{icon}</div>}
      <p className="text-[13.5px] text-foreground/80">{title}</p>
      {children && <div className="text-[12.5px] leading-relaxed text-muted-foreground">{children}</div>}
    </div>
  )
}

export function ErrorLine({ message, onRetry, className }: { message: string; onRetry?: () => void; className?: string }) {
  return (
    <div className={cn('flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-[12.5px]', className)}>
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

export function Badge({ children, tone = 'muted', className }: { children: ReactNode; tone?: 'muted' | 'success' | 'warning' | 'danger' | 'primary'; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium whitespace-nowrap',
        tone === 'muted' && 'bg-muted text-muted-foreground',
        tone === 'success' && 'bg-success/12 text-success',
        tone === 'warning' && 'bg-warning/14 text-warning',
        tone === 'danger' && 'bg-destructive/10 text-destructive',
        tone === 'primary' && 'bg-primary/10 text-primary',
        className,
      )}
    >
      {children}
    </span>
  )
}

export function Dot({ tone, className }: { tone: 'muted' | 'success' | 'warning' | 'danger' | 'primary'; className?: string }) {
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
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[1px]" />
        <D.Content
          className={cn(
            'fixed top-[14%] left-1/2 z-50 flex max-h-[76vh] -translate-x-1/2 flex-col rounded-xl border bg-popover shadow-2xl outline-none',
            className,
          )}
          style={{ width: `min(${width}px, calc(100vw - 48px))` }}
        >
          <div className="px-5 pt-5">
            <D.Title className="text-[15px] font-semibold">{title}</D.Title>
            <D.Description className={about ? 'mt-1 text-[12.5px] leading-relaxed text-muted-foreground' : 'sr-only'}>{about ?? title}</D.Description>
          </div>
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-1">{children}</div>
          {footer && <div className="flex items-center justify-end gap-2 px-5 pt-3 pb-5">{footer}</div>}
        </D.Content>
      </D.Portal>
    </D.Root>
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
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      about={about}
      width={400}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            autoFocus
            variant={destructive ? 'destructive' : 'primary'}
            onClick={() => {
              onConfirm()
              onOpenChange(false)
            }}
          >
            {confirm}
          </Button>
        </>
      }
    />
  )
}

/** A keyboard shortcut as macOS writes it, in small caps keys. */
export function Keys({ keys, className }: { keys: string; className?: string }) {
  return <kbd className={cn('font-sans text-[11.5px] tracking-wider text-muted-foreground/80', className)}>{keys}</kbd>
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
