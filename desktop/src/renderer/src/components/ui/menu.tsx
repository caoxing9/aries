import { Check, ChevronDown } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'

export const Menu = DropdownMenu.Root
export const MenuTrigger = DropdownMenu.Trigger

export function MenuContent({ className, sideOffset = 6, ...props }: ComponentProps<typeof DropdownMenu.Content>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={sideOffset}
        className={cn(
          'z-50 min-w-44 overflow-hidden rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg',
          'max-h-[min(420px,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto scroll-thin',
          className,
        )}
        {...props}
      />
    </DropdownMenu.Portal>
  )
}

export function MenuItem({
  className,
  destructive,
  ...props
}: ComponentProps<typeof DropdownMenu.Item> & { destructive?: boolean }) {
  return (
    <DropdownMenu.Item
      className={cn(
        'relative flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none',
        'data-[highlighted]:bg-accent data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground',
        destructive && 'text-destructive [&_svg]:text-destructive',
        className,
      )}
      {...props}
    />
  )
}

export const MenuSeparator = () => <DropdownMenu.Separator className="-mx-1 my-1 h-px bg-border" />

export const MenuLabel = ({ children }: { children: ReactNode }) => (
  <DropdownMenu.Label className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
    {children}
  </DropdownMenu.Label>
)

/** A choice among options, shown as a compact chip that opens a menu. */
export function Select<T extends string>({
  value,
  options,
  onChange,
  placeholder,
  icon,
  label,
  disabled,
}: {
  value: T | undefined
  options: { id: T; label: string; description?: string }[]
  onChange: (id: T) => void
  placeholder?: string
  icon?: ReactNode
  label?: string
  disabled?: boolean
}) {
  const current = options.find((o) => o.id === value)
  return (
    <Menu>
      <MenuTrigger asChild disabled={disabled || options.length === 0}>
        <button
          type="button"
          className={cn(
            'inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md px-2 text-[12.5px] text-muted-foreground outline-none',
            'hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground',
            'disabled:opacity-50 [&_svg]:size-3.5',
          )}
        >
          {icon}
          <span className="truncate">{current?.label ?? placeholder ?? 'Choose'}</span>
          <ChevronDown className="opacity-60" />
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="min-w-56">
        {label && <MenuLabel>{label}</MenuLabel>}
        {options.map((o) => (
          <MenuItem key={o.id} onSelect={() => onChange(o.id)} className="items-start">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{o.label}</span>
              {o.description && <span className="text-[11.5px] text-muted-foreground line-clamp-2">{o.description}</span>}
            </div>
            <Check className={cn('mt-0.5', o.id === value ? 'opacity-100' : 'opacity-0')} />
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  )
}
