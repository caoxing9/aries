import { Search } from 'lucide-react'
import { t } from '@/i18n'
import { FIND_EVENT } from '@aries/core/conversation'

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
        <Search className="size-(--icon-md)" />
      </button>
    </div>
  )
}
