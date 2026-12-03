import { Search } from 'lucide-react'
import { t } from '@/i18n'
import { FIND_EVENT } from '@aries/core/conversation'

/**
 * The open agent's tools in the header: find in the conversation. Its actions
 * (rename, fork, its sub-agents, archive) are the title's menu; stopping is
 * the composer's button.
 */
export function AgentTools() {
  return (
    <div className="no-drag flex shrink-0 items-center gap-1" data-testid="agent-tools">
      <button
        type="button"
        aria-label={t('Find in conversation')}
        title={t('Find in conversation')}
        onClick={() => window.dispatchEvent(new Event(FIND_EVENT))}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl)"
      >
        <Search className="size-4" />
      </button>
    </div>
  )
}
