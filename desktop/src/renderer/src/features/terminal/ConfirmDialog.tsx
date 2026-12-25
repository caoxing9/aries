import type { ReactNode } from 'react'
import { ConfirmDialog as Confirm } from '@/components/confirm-dialog'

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
  return <Confirm destructive={destructive} {...props} />
}
