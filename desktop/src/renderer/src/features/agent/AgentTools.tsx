import { Archive, Bot, GitCompare, MoreHorizontal, Pencil, Search, Square } from 'lucide-react'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@sophon/core/model'
import { archiveAgent, renameAgent, stopAgent } from '@/store/app'
import { FIND_EVENT } from '@sophon/core/conversation'
import { fork, useConversation } from '../conversation/store'
import { toggleSubagentsShown, useTimelineUi } from '../timeline/store'

/**
 * The open agent's actions in a row, at the end of the tab strip (the NSH
 * app's `agent_tools`): find, and its menu (fork, rename, its sub-agents,
 * stop, archive). Not its provider and state in words, as Claude's: the
 * model shows under the composer, the state on its row in the sidebar.
 */
export function AgentTools({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id]?.length ?? 0)
  const shown = useTimelineUi((s) => !!s.subagentsShown[agent.id])
  const [renaming, setRenaming] = useState(false)
  return (
    <div className="no-drag flex min-w-0 items-center gap-2" data-testid="agent-tools">
      <button
        type="button"
        aria-label={t('Find in conversation')}
        title={t('Find in conversation')}
        onClick={() => window.dispatchEvent(new Event(FIND_EVENT))}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl)"
      >
        <Search className="size-4" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('More')}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl) data-[state=open]:bg-(--hl)"
          >
            <MoreHorizontal className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          <DropdownMenuItem onSelect={() => void fork(agent)}>
            <GitCompare />
            {t('Fork into new agent')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil />
            {t('Rename')}
          </DropdownMenuItem>
          {subs > 0 && (
            <DropdownMenuItem onSelect={() => toggleSubagentsShown(agent.id)}>
              <Bot />
              {shown ? tf('Hide sub-agents · {}', subs) : tf('Show sub-agents · {}', subs)}
            </DropdownMenuItem>
          )}
          {isRunning(agent) && (
            <DropdownMenuItem onSelect={() => stopAgent(agent.id)}>
              <Square />
              {t('Stop')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => archiveAgent(agent.id)}>
            <Archive />
            {t('Archive agent')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PromptDialog open={renaming} onOpenChange={setRenaming} title={t('Rename')} initial={agent.title} confirm={t('Save')} onSubmit={(name) => renameAgent(agent.id, name)} />
    </div>
  )
}
