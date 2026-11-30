import { Dialog as D } from 'radix-ui'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'

/** Asks before something that cannot be undone (a delete, unsaved changes thrown away). */
export function ConfirmDialog({
  open,
  title,
  description,
  confirm,
  destructive = true,
  onConfirm,
  onOpenChange,
}: {
  open: boolean
  title: string
  description: ReactNode
  confirm: string
  destructive?: boolean
  onConfirm: () => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[1px]" />
        <D.Content
          className="fixed top-[28%] left-1/2 z-50 w-[400px] -translate-x-1/2 rounded-xl border bg-popover p-5 shadow-2xl outline-none"
          onOpenAutoFocus={(e) => {
            // The safe choice has the focus: Enter does not destroy anything by accident.
            e.preventDefault()
            ;(e.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('[data-cancel]')?.focus()
          }}
        >
          <D.Title className="text-[15px] font-semibold">{title}</D.Title>
          <D.Description className="mt-2 text-[13px] leading-relaxed text-muted-foreground">{description}</D.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" data-cancel onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              variant={destructive ? 'destructive' : 'default'}
              onClick={() => {
                onConfirm()
                onOpenChange(false)
              }}
            >
              {confirm}
            </Button>
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
