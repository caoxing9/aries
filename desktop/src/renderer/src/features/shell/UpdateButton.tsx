import { ArrowDownToLine } from 'lucide-react'
import { useShell } from '@/store/shell'

/**
 * At the sidebar's foot when an update has downloaded: one click restarts
 * into it. Nothing otherwise; checking happens on its own (and from the
 * app menu's "Check for Updates…").
 */
export function UpdateButton() {
  const update = useShell((s) => s.update)
  if (update.status !== 'ready') return null
  return (
    <div className="shrink-0 px-2 pb-2">
      <button
        type="button"
        onClick={() => window.sophon.updates.install()}
        title={`Restart to update to Sophon ${update.version}`}
        className="flex h-8 w-full items-center gap-2 rounded-md bg-primary/10 px-2.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-primary/15"
      >
        <ArrowDownToLine className="size-3.5" />
        <span className="min-w-0 flex-1 truncate text-left">Update to {update.version}</span>
        <span className="text-[11.5px] font-normal opacity-80">Restart</span>
      </button>
    </div>
  )
}
