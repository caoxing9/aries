// Loading, anywhere in the app: Aries's mark, cast small (features/shell/Mark.tsx).

import { WorkingMark } from "@/features/shell/Mark"

function Spinner({ className }: { className?: string }) {
  return <WorkingMark className={className} label="Loading" />
}

export { Spinner }
