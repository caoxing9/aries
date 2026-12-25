import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { WorkingMark } from '@/features/shell/Mark'

export function DelayedFallback({
  className = 'h-full',
  markClassName = 'size-5',
  delayMs = 150,
}: {
  className?: string
  markClassName?: string
  delayMs?: number
}) {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), delayMs)
    return () => clearTimeout(timer)
  }, [delayMs])
  if (!shown) return null
  return (
    <div className={cn('flex items-center justify-center text-muted-foreground', className)}>
      <WorkingMark className={markClassName} />
    </div>
  )
}
