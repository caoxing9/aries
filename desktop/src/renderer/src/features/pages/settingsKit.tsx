// The settings page's parts: a section's small label over a card of rows, or
// its heading and a line about it; a row's title and hint on the left, its
// control on the right; the segmented control (shadcn's tabs list); a
// select's trigger and its menu.

import { Check, ChevronDown } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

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

/** A settings row: title and hint on the left, the control on the right; a line above all but the first. */
export function SRow({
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
    <div className={cn('flex items-center gap-4 p-4 [&+&]:border-t', className)} data-slot="settings-row">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-[14px] text-foreground">{title}</div>
        {hint !== undefined && hint !== '' && (
          <div className="text-[12px] leading-snug text-muted-foreground">{hint}</div>
        )}
      </div>
      {children}
    </div>
  )
}

/** A row of its own shape (a field under its words): the same padding and line. */
export function SBlock({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-2 p-4 [&+&]:border-t [[data-slot=settings-row]+&]:border-t', className)}>
      {children}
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
