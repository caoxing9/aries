import { Check, ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

/** A choice among options, shown as a compact chip that opens a menu (model, mode, project…). */
export function Picker<T extends string>({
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
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled || options.length === 0}>
        <button
          type="button"
          className={cn(
            'inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md px-2 text-[12.5px] text-muted-foreground outline-none',
            'hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground',
            'focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 [&_svg]:size-3.5',
          )}
        >
          {icon}
          <span className="truncate">{current?.label ?? placeholder ?? 'Choose'}</span>
          <ChevronDown className="opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-[min(420px,var(--radix-dropdown-menu-content-available-height))] min-w-56"
      >
        {label && (
          <DropdownMenuLabel className="text-[11px] tracking-wide text-muted-foreground uppercase">
            {label}
          </DropdownMenuLabel>
        )}
        {options.map((o) => (
          <DropdownMenuItem key={o.id} onSelect={() => onChange(o.id)} className="items-start">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{o.label}</span>
              {o.description && (
                <span className="line-clamp-2 text-[11.5px] text-muted-foreground">{o.description}</span>
              )}
            </div>
            <Check className={cn('mt-0.5', o.id === value ? 'opacity-100' : 'opacity-0')} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
