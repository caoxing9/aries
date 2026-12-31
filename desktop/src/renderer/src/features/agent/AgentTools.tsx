import { ChevronsDownUp, ChevronsUpDown, Search } from 'lucide-react'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { setAllTurnsOpen, turnFoldsOf, useTimelineUi } from '../timeline/store'
import { FIND_EVENT } from '@aries/core/conversation'

export function AgentTools({ agentId }: { agentId: string }) {
  useZh()
  const collapsed = useTimelineUi((s) => !turnFoldsOf(s, agentId).defaultOpen)
  const label = collapsed ? t('Show full conversation') : t('Show final replies only')
  const Icon = collapsed ? ChevronsUpDown : ChevronsDownUp
  return (
    <div className="no-drag flex shrink-0 items-center gap-1" data-testid="agent-tools">
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={!collapsed}
        onClick={() => setAllTurnsOpen(agentId, collapsed)}
        className={cn(
          'flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40',
          !collapsed && 'bg-(--hl) text-foreground',
        )}
      >
        <Icon className="size-4" />
      </button>
      <button
        type="button"
        aria-label={t('Find in conversation')}
        title={t('Find in conversation')}
        onClick={() => window.dispatchEvent(new Event(FIND_EVENT))}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl)"
      >
        <Search className="size-(--icon-md)" />
      </button>
    </div>
  )
}
