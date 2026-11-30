import type { ReactNode } from 'react'
import { ConfirmDialog as Confirm } from '@/components/confirm-dialog'

/** Asks before something that cannot be undone (a delete, unsaved changes thrown away). */
export function ConfirmDialog({
  destructive = true,
  ...props
}: {
  open: boolean
  title: string
  description: ReactNode
  confirm: string
  destructive?: boolean
  onConfirm: () => void
  onOpenChange: (open: boolean) => void
}) {
  // An alert dialog: the focus starts on Cancel, so Enter destroys nothing by accident.
  return <Confirm destructive={destructive} {...props} />
}
