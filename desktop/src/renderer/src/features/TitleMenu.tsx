// The open conversation's title, as Claude's: pressed, where it works (the
// computer, the folder, the branch). The NSH app had these under the
// composer; they don't change once a conversation starts, so, as in
// Claude's, the composer keeps only what each message can change (the
// model, the effort, the access mode, the context), and the changes made
// show in the header, at its right.

import { ChevronDown, Copy, Folder, FolderOpen, GitBranch, Monitor } from 'lucide-react'
import type { ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, useZh } from '@/i18n'
import type { Agent, Workspace } from '@sophon/core/model'
import { tildify } from '@/lib/utils'
import { useApp } from '@/store/app'
import { openPanel } from '@/store/layout'
import { useHosts } from './hosts/store'

/** The computer it works on: the host's name, as the hosts list has it, or the service's. */
function useHostName(): string {
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  const named = hosts ? [...hosts.spaces, ...hosts.hosts].find((h) => h.current && h.id !== null) : undefined
  return named?.name || (conn.status === 'open' && conn.hostname ? conn.hostname : t('This Mac'))
}

function Row({ icon, label, detail, hint, onSelect }: { icon: ReactNode; label: string; detail?: string; hint?: string; onSelect?: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} disabled={!onSelect} className="items-start gap-2 data-[disabled]:opacity-100" title={hint ?? label}>
      <span className="mt-0.5 text-muted-foreground">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {detail && <span className="truncate text-[11.5px] text-muted-foreground">{detail}</span>}
      </span>
    </DropdownMenuItem>
  )
}

export function TitleMenu({ title, workspace, agent }: { title: string; workspace: Workspace; agent?: Agent }) {
  useZh()
  const host = useHostName()
  const dir = workspace.directory || agent?.cwd || ''
  const copy = (text: string) => void navigator.clipboard.writeText(text)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="title-menu"
          className="no-drag -ml-1.5 flex h-7 min-w-0 shrink items-center gap-1 rounded-md px-1.5 hover:bg-accent data-[state=open]:bg-accent"
        >
          <span className="min-w-0 truncate text-[14px] font-medium">{title}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72" data-testid="where-menu">
        <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Where it works')}</DropdownMenuLabel>
        <Row icon={<Monitor className="size-4" />} label={host} />
        {dir && <Row icon={<Folder className="size-4" />} label={dir.replace(/\/+$/, '').split('/').pop() ?? dir} detail={tildify(dir)} hint={dir} onSelect={() => copy(dir)} />}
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
            <DropdownMenuItem onSelect={() => void window.sophon.revealPath(dir)}>
              <FolderOpen />
              {t('Show in Finder')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The changes made in the workspace, at the header's right: pressed, the Changes page. */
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
