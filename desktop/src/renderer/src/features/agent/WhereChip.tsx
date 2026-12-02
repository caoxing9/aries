// Under a conversation's composer, at the left, as Claude's: the project it
// runs in (and the worktree's branch). Only when the sidebar does not say
// so already: grouped by agent or in one list, a conversation's row has
// no project over it.

import { Folder, GitBranch } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'
import { tildify } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useLayout } from '@/store/layout'

export function WhereChip({ workspaceId, cwd }: { workspaceId?: string; cwd?: string }) {
  const grouped = useLayout((l) => l.organize.mode === 'project')
  const workspace = useApp((s) => (workspaceId ? s.workspaces[workspaceId] : undefined))
  const project = useApp((s) => (workspace ? s.projects[workspace.projectId] : undefined))
  if (grouped) return null
  const dir = workspace?.directory ?? cwd
  if (!dir) return null
  const name = project?.name ?? workspace?.projectName ?? dir.split('/').filter(Boolean).pop() ?? dir
  const branch = workspace?.kind === 'worktree' ? workspace.branch : undefined
  return (
    <div className="flex min-w-0 flex-1 items-center" data-testid="composer-where">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={t('Project folder')}
            onClick={() => void window.aries.revealPath(dir)}
            className="flex h-7 min-w-0 max-w-[280px] shrink items-center gap-1.5 rounded-full px-2 text-[13px] text-foreground/85 outline-none hover:bg-accent"
          >
            <Folder className="size-[14px] shrink-0 text-muted-foreground" />
            <span className="truncate">{name}</span>
            {branch && (
              <>
                <GitBranch className="size-[13px] shrink-0 text-muted-foreground" />
                <span className="truncate text-muted-foreground">{branch}</span>
              </>
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">{tildify(dir)}</TooltipContent>
      </Tooltip>
    </div>
  )
}
