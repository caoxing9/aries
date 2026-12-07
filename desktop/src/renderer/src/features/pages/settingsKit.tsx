// The settings page's parts: a section's small label over a card of rows, or
// its heading and a line about it; a row's title and hint on the left, its
// control on the right; a collapsible Advanced fold at the foot of a card
// (after T3 Code's AdvancedSettings); the segmented control; a select's trigger
// and its menu.

import { Check, ChevronDown, ChevronRight, RotateCcw } from 'lucide-react'
import { createContext, type ComponentProps, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

const SettingsHighlightContext = createContext<string | null>(null)

/** Provides the setting row id jumped to from search so rows highlight and folded sections open. */
export function SettingsHighlightProvider({ targetId, children }: { targetId: string | null; children: ReactNode }) {
  return <SettingsHighlightContext.Provider value={targetId}>{children}</SettingsHighlightContext.Provider>
}

export function useSettingsHighlight(): string | null {
  return useContext(SettingsHighlightContext)
}

/** A card: rounded, bordered, on the card colour. */
export function SCard({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm', className)}
      {...props}
    />
  )
}

/** A section: its small label over its card. */
export function SSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="text-[12px] font-medium text-muted-foreground">{title}</div>
      {children}
    </section>
  )
}

/** A section with a heading and a line about it over its card. */
export function SSectionAbout({ title, about, children }: { title: ReactNode; about: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="text-[14px] font-semibold text-foreground">{title}</div>
        <div className="text-[12px] text-muted-foreground">{about}</div>
      </div>
      {children}
    </section>
  )
}

/** A subtle reset-to-default icon button that sits beside a modified setting control. */
export function SResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <RotateCcw className="size-3.5" />
    </button>
  )
}

/** A settings row: title and hint on the left, the control on the right; a line above all but the first. */
export function SRow({
  id,
  title,
  hint,
  reset,
  children,
  className,
}: {
  id?: string
  title: ReactNode
  hint?: ReactNode
  reset?: ReactNode
  children?: ReactNode
  className?: string
}) {
  const highlighted = useSettingsHighlight()
  const active = !!id && highlighted === id
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => {
      ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [active])
  return (
    <div
      ref={ref}
      id={id ? `setting-${id}` : undefined}
      className={cn(
        'flex items-center gap-4 p-4 transition-colors duration-300 [&+&]:border-t',
        active && 'bg-accent/55',
        className,
      )}
      data-slot="settings-row"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-[14px] text-foreground">{title}</div>
        {hint !== undefined && hint !== '' && (
          <div className="text-[12px] leading-snug text-muted-foreground">{hint}</div>
        )}
      </div>
      {reset}
      {children}
    </div>
  )
}

/** A row of its own shape (a field under its words): the same padding and line. */
export function SBlock({ id, children, className }: { id?: string; children: ReactNode; className?: string }) {
  const highlighted = useSettingsHighlight()
  const active = !!id && highlighted === id
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => {
      ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [active])
  return (
    <div
      ref={ref}
      id={id ? `setting-${id}` : undefined}
      className={cn(
        'flex flex-col gap-2 p-4 transition-colors duration-300 [&+&]:border-t [[data-slot=settings-row]+&]:border-t',
        active && 'bg-accent/55',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * Folds lower-frequency rows at the foot of an SCard (after T3 Code's AdvancedSettings).
 * Opens automatically when search jumps to one of `targetIds`.
 */
export function SAdvanced({
  label,
  targetIds = [],
  defaultOpen = false,
  children,
}: {
  label: ReactNode
  targetIds?: string[]
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const highlighted = useSettingsHighlight()
  const [seen, setSeen] = useState<string | null>(null)
  if (seen !== highlighted) {
    setSeen(highlighted)
    if (highlighted && targetIds.includes(highlighted)) setOpen(true)
  }
  return (
    <div className="border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-10 w-full items-center gap-1.5 px-4 text-left text-[12px] font-medium text-muted-foreground outline-none transition-colors hover:bg-accent/35 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform duration-150', open && 'rotate-90')} />
        <span>{label}</span>
      </button>
      {open && <div className="border-t">{children}</div>}
    </div>
  )
}

/** One of a few choices: shadcn's tabs list, as a segmented control. */
export function Seg<T extends string | number | boolean | null>({
  value,
  options,
  onChange,
  label,
  className,
}: {
  value: T
  options: { id: T; label: ReactNode }[]
  onChange: (id: T) => void
  label?: string
  className?: string
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn(
        'inline-flex h-9 w-fit shrink-0 items-center rounded-lg bg-muted p-[3px] text-muted-foreground',
        className,
      )}
    >
      {options.map((o) => {
        const on = o.id === value
        return (
          <button
            key={String(o.id)}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => !on && onChange(o.id)}
            className={cn(
              'inline-flex h-full items-center justify-center rounded-md px-2.5 text-[14px] font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
              on ? 'bg-background text-foreground shadow-sm dark:bg-input/60' : 'hover:text-foreground',
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** A select's trigger: its icon, what is chosen, a chevron. */
export function SelectTrigger({
  icon,
  label,
  className,
  ...props
}: { icon?: ReactNode; label: ReactNode } & ComponentProps<'button'>) {
  return (
    <button
      type="button"
      className={cn(
        'flex h-7 min-w-0 shrink items-center gap-1.5 rounded-md border bg-background pr-2 pl-3 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-accent/50 [&>svg]:shrink-0',
        className,
      )}
      {...props}
    >
      {icon && <span className="text-muted-foreground [&_svg]:size-[15px]">{icon}</span>}
      <span className="max-w-[220px] truncate text-[12px] font-medium text-foreground">{label}</span>
      <ChevronDown className="size-3.5 text-muted-foreground" />
    </button>
  )
}

export interface MenuItem {
  id: string
  label: ReactNode
  hint?: ReactNode
  checked?: boolean
  onSelect: () => void
}

export interface MenuGroup {
  heading?: ReactNode
  items: MenuItem[]
}

/** A select: its trigger and a menu of groups, the chosen one checked. */
export function Select({
  icon,
  label,
  groups,
  ariaLabel,
  maxHeight = 420,
}: {
  icon?: ReactNode
  label: ReactNode
  groups: MenuGroup[]
  ariaLabel?: string
  maxHeight?: number
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <SelectTrigger icon={icon} label={label} aria-label={ariaLabel} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[220px] overflow-y-auto" style={{ maxHeight }}>
        {groups.map((g, gi) => (
          <div key={gi}>
            {gi > 0 && <DropdownMenuSeparator />}
            {g.heading && (
              <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">
                {g.heading}
              </DropdownMenuLabel>
            )}
            {g.items.map((item) => (
              <DropdownMenuItem key={item.id} onSelect={item.onSelect} className="items-start gap-2 text-[13px]">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{item.label}</span>
                  {item.hint && <span className="text-[12px] text-muted-foreground">{item.hint}</span>}
                </span>
                <Check className={cn('mt-0.5 size-4', !item.checked && 'invisible')} />
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
