// Under a conversation's composer, at the left, as Claude's: the project it
// runs in (and the worktree's branch). Only when the sidebar does not say
// so already: grouped by agent or in one list, a conversation's row has
// no project over it.

import { Folder, FolderPlus, GitBranch, Plus, X } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { plural, t } from '@/i18n'
import { providerFamily } from '@aries/core/model'
import { cn, tildify } from '@/lib/utils'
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
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={t('Project folder')}
          onClick={() => void window.aries.revealPath(dir)}
          data-testid="composer-where"
          className="flex h-7 min-w-0 max-w-[240px] shrink items-center gap-1.5 rounded-full px-2 text-[13px] text-foreground/85 outline-none hover:bg-accent"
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
  )
}

/** Extra directories Antigravity may access (`--add-dir` / ACP `additionalDirectories`). */
export function AdditionalDirsChip({
  provider,
  cwd,
  dirs,
  onChange,
}: {
  provider?: string
  cwd?: string
  dirs: string[]
  onChange: (dirs: string[]) => void
}) {
  const providers = useApp((s) => s.providers)
  const [open, setOpen] = useState(false)
  if (!provider || providerFamily(provider, providers) !== 'antigravity') return null
  const norm = (p: string) => p.replace(/\/+$/, '') || '/'
  const root = cwd ? norm(cwd) : ''
  const add = async () => {
    const picked = await window.aries.pickFolder?.()
    if (!picked) return
    const clean = norm(picked)
    if (clean === root || dirs.some((d) => norm(d) === clean)) return
    onChange([...dirs, clean])
  }
  const remove = (dir: string) => onChange(dirs.filter((d) => d !== dir))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t('Additional folders')}
              data-testid="additional-dirs-chip"
              className={cn(
                'flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] outline-none hover:bg-accent',
                dirs.length > 0 ? 'text-foreground/85' : 'text-muted-foreground',
              )}
            >
              <FolderPlus className="size-[14px] shrink-0" />
              {dirs.length > 0 && <span>+{plural(dirs.length, '1 folder', '{} folders')}</span>}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">
          {dirs.length > 0 ? dirs.map(tildify).join(', ') : t('Additional folders')}
        </TooltipContent>
      </Tooltip>
      <PopoverContent align="start" className="w-[320px] p-3">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px] font-medium text-foreground">{t('Additional folders')}</span>
            <span className="text-[11px] text-muted-foreground">
              {t('Extra directories Antigravity can read and edit in this conversation.')}
            </span>
          </div>
          <div className="flex max-h-[200px] flex-col gap-1 overflow-y-auto">
            {cwd && (
              <div className="flex items-center gap-2 rounded-md bg-muted/40 px-2 py-1.5 text-[12px]">
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={cwd}>
                  {tildify(cwd)}
                </span>
                <span className="shrink-0 text-[10px] text-(--fg-faint)">{t('Primary')}</span>
              </div>
            )}
            {dirs.map((d) => (
              <div key={d} className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px]">
                <button
                  type="button"
                  onClick={() => void window.aries.revealPath(d)}
                  title={d}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline"
                >
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">{tildify(d)}</span>
                </button>
                <button
                  type="button"
                  aria-label={t('Remove')}
                  onClick={() => remove(d)}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
          <Button size="sm" variant="outline" className="w-full justify-center" onClick={() => void add()}>
            <Plus className="size-3.5" />
            {t('Add folder…')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
