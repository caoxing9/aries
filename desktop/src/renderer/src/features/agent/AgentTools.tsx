import { Archive, Bot, GitCompare, MoreHorizontal, Pencil, Search, Square } from 'lucide-react'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import { archiveAgent, renameAgent, stopAgent } from '@/store/app'
import { FIND_EVENT, type Subagent, sortSubagents } from '@aries/core/conversation'
import { fork, openSubagent, useConversation } from '../conversation/store'
import { StatusDot } from '../StatusDot'

/**
 * The open agent's actions in a row, at the end of the tab strip: find,
 * and its menu (fork, rename, its sub-agents,
 * stop, archive). Not its provider and state in words, as Claude's: the
 * model shows under the composer, the state on its row in the sidebar.
 */
const NO_SUBS: Subagent[] = []

export function AgentTools({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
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
          {/* Every sub-agent, done ones too, each opening its conversation (the ones at work are also the line at the conversation's end). */}
          {subs.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Bot />
                {tf('Sub-agents · {}', subs.length)}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-[360px] w-80 overflow-y-auto">
                {sortSubagents(subs).map((s) => (
                  <DropdownMenuItem key={s.id} onSelect={() => openSubagent(agent.id, s.id)}>
                    <StatusDot
                      status={
                        s.status === 'running'
                          ? 'running'
                          : s.status === 'failed'
                            ? 'failed'
                            : s.status === 'completed'
                              ? 'done'
                              : ''
                      }
                    />
                    <span className="min-w-0 flex-1 truncate">{s.title}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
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
      <PromptDialog
        open={renaming}
        onOpenChange={setRenaming}
        title={t('Rename')}
        initial={agent.title}
        confirm={t('Save')}
        onSubmit={(name) => renameAgent(agent.id, name)}
      />
    </div>
  )
}
