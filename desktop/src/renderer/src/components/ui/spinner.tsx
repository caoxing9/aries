import { WorkingMark } from '@/features/shell/Mark'

function Spinner({ className }: { className?: string }) {
  return <WorkingMark className={className} label="Loading" />
}

export { Spinner }
