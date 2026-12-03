// The open conversation's title, as Claude's: pressed, where it works (the
// computer, the folder, the branch). They don't change once a
// conversation starts, so, as in
// Claude's, the composer keeps only what each message can change (the
// model, the effort, the access mode, the context), and the changes made
// show in the header, at its right.

import {
  Archive,
  ArrowRightLeft,
  Bot,
  ChevronDown,
  Copy,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  MessageSquareDashed,
  Monitor,
  Pencil,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import type { Agent, Workspace } from '@aries/core/model'
import { tildify } from '@/lib/utils'
import { archiveAgent, renameAgent, useApp } from '@/store/app'
import { type Subagent, sortSubagents } from '@aries/core/conversation'
import { fork, openSubagent, useConversation } from './conversation/store'
import { openHandoffDialog, openSideChatDialog } from './orchestration'
import { StatusDot } from './StatusDot'
import { openPanel } from '@/store/layout'
import { useHosts } from './hosts/store'

/** The computer it works on: the host's name, as the hosts list has it, or the service's. */
function useHostName(): string {
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  const named = hosts ? [...hosts.spaces, ...hosts.hosts].find((h) => h.current && h.id !== null) : undefined
  return named?.name || (conn.status === 'open' && conn.hostname ? conn.hostname : t('This Mac'))
}

function Row({
  icon,
  label,
  detail,
  hint,
  onSelect,
}: {
  icon: ReactNode
  label: string
  detail?: string
  hint?: string
  onSelect?: () => void
}) {
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      disabled={!onSelect}
      className="items-start gap-2 data-[disabled]:opacity-100"
      title={hint ?? label}
    >
      <span className="mt-0.5 text-muted-foreground">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {detail && <span className="truncate text-[11.5px] text-muted-foreground">{detail}</span>}
      </span>
    </DropdownMenuItem>
  )
}

/** A menu row with its letter at the right: pressed while the menu is open, it runs (as Claude's). */
function Lettered({
  icon,
  label,
  letter,
  onSelect,
  danger,
}: {
  icon: ReactNode
  label: string
  letter: string
  onSelect: () => void
  danger?: boolean
}) {
  return (
    <DropdownMenuItem onSelect={onSelect} variant={danger ? 'destructive' : 'default'}>
      {icon}
      {label}
      <DropdownMenuShortcut className="tracking-normal">{letter}</DropdownMenuShortcut>
    </DropdownMenuItem>
  )
}

/**
 * The open conversation's title, as Claude's: pressed, it turns into a field
 * to rename it in place (Return keeps it, Escape leaves it); the chevron
 * beside it opens what can be done with the conversation (where it works,
 * rename, fork, archive; each with its letter).
 */
export function TitleMenu({ title, workspace, agent }: { title: string; workspace: Workspace; agent?: Agent }) {
  useZh()
  const host = useHostName()
  const dir = workspace.directory || agent?.cwd || ''
  const copy = (text: string) => void navigator.clipboard.writeText(text)
  const [editing, setEditing] = useState(false)
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState(title)
  const field = useRef<HTMLInputElement>(null)
  // Pressed in the menu, the field opens once the menu has closed (it takes the focus back otherwise).
  const renameNext = useRef(false)
  const startRename = () => {
    if (!agent) return
    setTyped(title)
    setEditing(true)
  }
  useEffect(() => {
    if (editing) field.current?.select()
  }, [editing])
  // Another conversation: no field left open on it.
  useEffect(() => setEditing(false), [agent?.id])
  const save = () => {
    setEditing(false)
    const name = typed.trim()
    if (agent && name && name !== title) renameAgent(agent.id, name)
  }
  const actions: Record<string, () => void> = agent
    ? {
        r: () => (renameNext.current = true),
        h: () => openHandoffDialog(agent),
        s: () => openSideChatDialog(agent),
        f: () => void fork(agent),
        a: () => archiveAgent(agent.id),
      }
    : {}
  const run = (key: string) => {
    setOpen(false)
    actions[key]?.()
  }

  return (
    <div className="no-drag -ml-1.5 flex min-w-0 shrink items-center gap-0.5">
      {editing ? (
        <input
          ref={field}
          value={typed}
          aria-label={t('Rename')}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') save()
            else if (e.key === 'Escape') setEditing(false)
          }}
          className="h-7 min-w-[120px] rounded-md border border-ring/60 bg-background px-1.5 text-[14px] font-medium outline-none ring-[3px] ring-ring/20"
          style={{ width: `calc(${Math.max(8, typed.length + 2)}ch + 1rem)`, maxWidth: '100%' }}
          data-testid="title-field"
        />
      ) : (
        <button
          type="button"
          onClick={startRename}
          disabled={!agent}
          title={agent ? t('Rename') : undefined}
          className="flex h-7 min-w-0 items-center rounded-md px-1.5 enabled:hover:bg-accent disabled:cursor-default"
          data-testid="title-text"
        >
          <span className="min-w-0 truncate text-[14px] font-medium">{title}</span>
        </button>
      )}
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('Conversation actions')}
            title={t('Conversation actions')}
            data-testid="title-menu"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
          >
            <ChevronDown className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-60"
          data-testid="where-menu"
          onKeyDown={(e) => {
            const key = e.key.toLowerCase()
            if (!e.metaKey && !e.ctrlKey && !e.altKey && actions[key]) {
              e.preventDefault()
              run(key)
            }
          }}
          onCloseAutoFocus={(e) => {
            if (!renameNext.current) return
            renameNext.current = false
            e.preventDefault()
            startRename()
          }}
        >
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderOpen />
              {t('Where it works')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-72">
              <Row icon={<Monitor className="size-4" />} label={host} />
              {dir && (
                <Row
                  icon={<Folder className="size-4" />}
                  label={dir.replace(/\/+$/, '').split('/').pop() ?? dir}
                  detail={tildify(dir)}
                  hint={dir}
                  onSelect={() => copy(dir)}
                />
              )}
              {workspace.branch && (
                <Row
                  icon={<GitBranch className="size-4" />}
                  label={workspace.branch}
                  detail={workspace.kind === 'worktree' ? t('Worktree') : undefined}
                  onSelect={() => copy(workspace.branch ?? '')}
                />
              )}
              {dir && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => void window.aries.revealPath(dir)}>
                    <FolderOpen />
                    {t('Show in Finder')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => copy(dir)}>
                    <Copy />
                    {t('Copy path')}
                  </DropdownMenuItem>
                  {workspace.branch && (
                    <DropdownMenuItem onSelect={() => copy(workspace.branch ?? '')}>
                      <Copy />
                      {t('Copy branch name')}
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {agent && (
            <>
              <DropdownMenuSeparator />
              <Lettered icon={<Pencil />} label={t('Rename')} letter="R" onSelect={() => (renameNext.current = true)} />
              <Lettered
                icon={<ArrowRightLeft />}
                label={t('Handoff to another model…')}
                letter="H"
                onSelect={() => openHandoffDialog(agent)}
              />
              <Lettered
                icon={<MessageSquareDashed />}
                label={t('Side chat (/btw)')}
                letter="S"
                onSelect={() => openSideChatDialog(agent)}
              />
              <Lettered
                icon={<GitFork />}
                label={t('Fork conversation')}
                letter="F"
                onSelect={() => void fork(agent)}
              />
              {/* Every sub-agent, done ones too, each opening its conversation (the ones at work are also the line at the conversation's end). */}
              <Subagents agent={agent} />
              <DropdownMenuSeparator />
              <Lettered icon={<Archive />} label={t('Archive')} letter="A" onSelect={() => archiveAgent(agent.id)} />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** The changes made in the workspace, at the header's right: pressed, the Changes page. */
const NO_SUBS: Subagent[] = []

function Subagents({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  if (!subs.length) return null
  return (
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
  )
}

export function ChangesChip({ workspace }: { workspace: Workspace }) {
  useZh()
  if (workspace.additions + workspace.deletions <= 0) return null
  return (
    <button
      type="button"
      aria-label={t('Show changes')}
      title={t('Show changes')}
      onClick={() => openPanel('changes', 'right')}
      className="no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 font-mono text-[12.5px] hover:bg-accent"
      data-testid="changes-chip"
    >
      <span className="text-success">+{workspace.additions}</span>
      <span className="text-destructive">−{workspace.deletions}</span>
    </button>
  )
}
