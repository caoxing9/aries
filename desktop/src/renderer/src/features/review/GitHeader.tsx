// What git and the workspace's scripts put in its header, as the NSH app's
// (`workspace.rs` `scripts_menu`): the scripts and services menu, a pill
// at the right. Git itself is the palette's (⌘K: commit, push, pull,
// switch branch, stash, pull requests); `GitRefresh` keeps what it offers
// (whether a pull request is open) up to date while a workspace is open.

import { Globe, Play, Square } from 'lucide-react'
import { useEffect } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf } from '@/i18n'
import type { Workspace } from '@sophon/core/model'
import { cn } from '@/lib/utils'
import { client, failed, onServiceEvent } from '@/store/app'
import { openInBrowser } from '../timeline/store'
import { scriptsOf } from './git'
import { refreshGit, refreshStatus } from './store'

/** Keeps the workspace's git state fresh: on opening, on focus, when the record says the tree moved. Draws nothing. */
export function GitRefresh({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  useEffect(() => {
    refreshGit(cwd, true)
    const onFocus = () => refreshGit(cwd)
    window.addEventListener('focus', onFocus)
    const off = onServiceEvent('workspace_update', (p) => {
      const w = p.workspace as { id?: string } | undefined
      if (w?.id === workspace.id) refreshStatus(cwd)
    })
    return () => {
      window.removeEventListener('focus', onFocus)
      off()
    }
  }, [cwd, workspace.id])
  return null
}

function runScript(workspaceId: string, name: string, start: boolean) {
  client
    .request(start ? 'workspace.script.start.request' : 'workspace.script.stop.request', { workspaceId, scriptName: name })
    .catch(failed(start ? tf('Could not start {}', name) : tf('Could not stop {}', name)))
}

/** The workspace's scripts and services (`paseo.json`): run state, health, start / stop, and a running one's page. */
export function ScriptsMenu({ workspace }: { workspace: Workspace }) {
  const scripts = scriptsOf(workspace)
  if (!scripts.length) return null
  const running = scripts.filter((s) => s.running).length
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-foreground/15 px-3 outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Play className={cn('size-[13px]', running ? 'text-success' : 'text-muted-foreground')} />
          <span className="text-[12px] font-medium">
            {t('Scripts')}
            {running > 0 && ` · ${running}`}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        {scripts.map((s) => {
          const state = s.running ? (s.healthy === false ? t('Running · unhealthy') : t('Running')) : t('Stopped')
          return (
            <div key={s.name}>
              <DropdownMenuItem onSelect={() => runScript(workspace.id, s.name, !s.running)} className="items-start">
                {s.running ? <Square className="mt-0.5" /> : <Play className="mt-0.5" />}
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{s.name}</span>
                  <span className="text-[12px] text-muted-foreground">
                    {state} · {s.running ? t('click to stop') : t('click to start')}
                  </span>
                </div>
              </DropdownMenuItem>
              {/* Beside the conversation, as Claude's preview. */}
              {s.running && s.url && (
                <DropdownMenuItem onSelect={() => openInBrowser(s.url as string)}>
                  <Globe />
                  <span className="truncate">{tf('Open {}', s.url)}</span>
                </DropdownMenuItem>
              )}
            </div>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
