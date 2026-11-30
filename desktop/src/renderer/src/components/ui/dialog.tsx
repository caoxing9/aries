import { Dialog as D } from 'radix-ui'
import { type FormEvent, useEffect, useState } from 'react'
import { Button } from './button'

/** Asks for one line of text (a new name). */
export function PromptDialog({
  open,
  title,
  initial,
  confirm = 'Save',
  onSubmit,
  onOpenChange,
}: {
  open: boolean
  title: string
  initial: string
  confirm?: string
  onSubmit: (value: string) => void
  onOpenChange: (open: boolean) => void
}) {
  const [value, setValue] = useState(initial)
  useEffect(() => {
    if (open) setValue(initial)
  }, [open, initial])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!value.trim()) return
    onSubmit(value.trim())
    onOpenChange(false)
  }
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[1px]" />
        <D.Content className="fixed top-[28%] left-1/2 z-50 w-[400px] -translate-x-1/2 rounded-xl border bg-popover p-5 shadow-2xl outline-none">
          <D.Title className="text-[15px] font-semibold">{title}</D.Title>
          <D.Description className="sr-only">{title}</D.Description>
          <form onSubmit={submit} className="mt-4 flex flex-col gap-4">
            <input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="h-9 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring/40"
            />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" disabled={!value.trim()}>
                {confirm}
              </Button>
            </div>
          </form>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
