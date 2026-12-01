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
import { type Agent, isRunning } from '@/lib/model'
import { archiveAgent, renameAgent, stopAgent, useApp } from '@/store/app'
import { FIND_EVENT } from '../conversation/lib'
import { fork, useConversation } from '../conversation/store'
import { toggleSubagentsShown, useTimelineUi } from '../timeline/store'

/** An agent's state in a word, as the NSH app's `Status::label`. */
function statusWord(agent: Agent): string {
  if (agent.pending.length) return t('Needs input')
  if (agent.status === 'running' || agent.status === 'initializing') return t('Running')
  if (agent.status === 'error') return t('Failed')
  return t('Idle')
}

/**
 * The open agent's state and actions in a row, at the end of the tab strip
 * (the NSH app's `agent_tools`): its provider and status, find, and its
 * menu (fork, rename, its sub-agents, stop, archive).
 */
export function AgentTools({ agent }: { agent: Agent }) {
  const provider = useApp((s) => s.providers.find((p) => p.id === agent.provider)?.label) ?? agent.provider
  const subs = useConversation((s) => s.subagents[agent.id]?.length ?? 0)
  const shown = useTimelineUi((s) => !!s.subagentsShown[agent.id])
  const [renaming, setRenaming] = useState(false)
  return (
    <div className="no-drag flex min-w-0 items-center gap-2" data-testid="agent-tools">
      <span className="min-w-0 shrink truncate text-[12px] text-(--fg-faint)">{`${provider} · ${statusWord(agent)}`}</span>
      <span className="w-1" />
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
            className="flex size-[26px] shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-(--hl) data-[state=open]:bg-(--hl)"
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
