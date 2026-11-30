import { FileText, GitFork, Pencil, Quote, RotateCcw, Undo2 } from 'lucide-react'
import { createContext, useContext, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isRunning } from '@/lib/model'
import type { Item } from '@/lib/timeline'
import { cn } from '@/lib/utils'
import { setDraft, useApp } from '@/store/app'
import { CopyButton } from '../timeline/Markdown'
import { type RewindMode, rewindModes } from './lib'
import { editFrom, fork, rewind } from './store'

/** What the rows of a conversation may do: none in a sub-agent's, read-only one. */
export interface TimelineActions {
  agentId: string
  readOnly: boolean
  /** Puts the composer's caret back (after Quote, Edit). */
  focusComposer?: () => void
}

export const TimelineActionsContext = createContext<TimelineActions | null>(null)

const MODES: Record<RewindMode, { label: string; icon: React.ReactNode }> = {
  conversation: { label: 'Conversation only', icon: <Undo2 /> },
  files: { label: 'Files only', icon: <FileText /> },
  both: { label: 'Conversation and files', icon: <RotateCcw /> },
}

function addToDraft(agentId: string, text: string, first = false): void {
  const draft = useApp.getState().drafts[agentId] ?? ''
  if (!draft.trim()) setDraft(agentId, text)
  else setDraft(agentId, first ? `${text}\n\n${draft.trimStart()}` : `${draft.trimEnd()}\n\n${text}`)
}

/** Under a user message on hover: copy, write it again from here, rewind to before it. */
export function UserActions({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  const [busy, setBusy] = useState(false)
  const modes = agent ? rewindModes(agent.provider) : []
  const working = !!agent && isRunning(agent)
  const canRewind = !!ctx && !ctx.readOnly && !!agent && !!item.messageId && modes.length > 0
  return (
    <div
      className={cn(
        'mt-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100',
        busy && 'opacity-100',
      )}
    >
      {item.at && <span className="mr-1 text-[11.5px] text-muted-foreground tabular-nums">{sentAt(item.at)}</span>}
      {canRewind && modes.includes('conversation') && (
        <Button variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title={working ? 'Stop the agent to edit' : 'Edit: rewind to here and write it again'}
          aria-label="Edit message"
          disabled={working || busy}
          onClick={() => {
            if (!agent) return
            setBusy(true)
            void editFrom(agent, item, (text) => addToDraft(agent.id, text)).finally(() => {
              setBusy(false)
              ctx?.focusComposer?.()
            })
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
      )}
      {canRewind && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost"
              size="icon-xs"
              className="text-muted-foreground data-[state=open]:bg-accent"
              title={working ? 'Stop the agent to rewind' : 'Rewind to before this message'}
              aria-label="Rewind"
              disabled={working || busy}
            >
              <RotateCcw className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuLabel>Rewind to before this</DropdownMenuLabel>
            {modes.map((mode) => (
              <DropdownMenuItem
                key={mode}
                onSelect={() => {
                  if (!agent || !item.messageId) return
                  setBusy(true)
                  void rewind(agent.id, item.messageId, mode).finally(() => setBusy(false))
                }}
              >
                {MODES[mode].icon}
                {MODES[mode].label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <CopyButton text={item.text} />
    </div>
  )
}

/** Under a reply on hover: copy it, quote it into the composer, fork the conversation. */
export function ReplyActions({ text }: { text: string }) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  return (
    <div className="mt-1 -ml-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
      <CopyButton text={text} />
      {ctx && !ctx.readOnly && agent && (
        <>
          <Button variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="Quote in your reply"
            aria-label="Quote"
            onClick={() => {
              const quoted = text
                .trim()
                .split('\n')
                .map((l) => `> ${l}`)
                .join('\n')
              addToDraft(agent.id, quoted, true)
              ctx.focusComposer?.()
            }}
          >
            <Quote className="size-3.5" />
          </Button>
          <Button variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="Fork: a new conversation that starts from this one"
            aria-label="Fork"
            onClick={() => void fork(agent)}
          >
            <GitFork className="size-3.5" />
          </Button>
        </>
      )}
    </div>
  )
}

/** When a message was sent, short: its time today, else its day too. */
function sentAt(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return at.toDateString() === new Date().toDateString()
    ? time
    : `${at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`
}
