// The New workspace screen, as the NSH app's (`new_workspace.rs`): a title
// and, beside it, the other way to begin (sessions started outside
// Sophon); the project and Local | Worktree (a worktree's base branch and
// its new branch's name); the composer with its agent controls; a hint
// under it. One request makes the workspace and starts its first agent.

import { Check, ChevronDown, Download, Folder, FolderOpen, GitBranch } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Segmented } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { cn, tildify } from '@/lib/utils'
import { addProject, client, createWorkspace, type NewAgentChoice, rememberChoice, setDraft, showPage, useApp } from '@/store/app'
import { Composer, ComposerHint } from './agent/Composer'
import { DraftPickers, initialChoice } from './agent/pickers'
import { conversationContext, runNative } from './composer/actions'
import { ChipPreview } from './composer/bars'
import type { Outgoing } from './composer/doc'
import { McpDialog } from './composer/Mcp'
import { native } from './composer/slash'
import { clearAttachments, firstMessage } from './conversation/store'

const trigger =
  'flex h-[30px] min-w-0 items-center gap-1.5 rounded-full px-2 text-[14px] outline-none hover:bg-accent/70 data-[state=open]:bg-accent/70'

/** A workspace and its first conversation, in one go. */
export function NewWorkspace({ projectId }: { projectId?: string }) {
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const list = useMemo(() => Object.values(projects).filter((p) => p.rootPath).sort((a, b) => a.name.localeCompare(b.name)), [projects])
  useZh()

  const [project, setProject] = useState(projectId ?? list[0]?.id)
  const [worktree, setWorktree] = useState(false)
  const [base, setBase] = useState<string | undefined>()
  const [branchName, setBranchName] = useState('')
  const [branches, setBranches] = useState<string[]>([])
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (projectId) setProject(projectId)
  }, [projectId])
  useEffect(() => {
    if (!project && list[0]) setProject(list[0].id)
  }, [list, project])
  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const chosen = project ? projects[project] : undefined
  const isGit = chosen?.kind === 'git'
  const tree = worktree && isGit

  // A worktree's branches to start from.
  useEffect(() => {
    if (!tree || !chosen) return
    client
      .request('branch_suggestions_request', { cwd: chosen.rootPath, query: '', limit: 60 })
      .then((p) => setBranches(Array.isArray(p.branches) ? p.branches.filter((b): b is string => typeof b === 'string') : []))
      .catch(() => setBranches([]))
  }, [tree, chosen])

  const submit = async (out: Outgoing): Promise<boolean> => {
    const command = out.attachments.length ? null : native(out.message)
    if (command) {
      void runNative(command, undefined, chosen?.rootPath, choice)
      return true
    }
    if (!chosen) {
      setError(t('Choose a project first: the conversation runs in its folder'))
      return false
    }
    if (!choice.provider || busy) return false
    let text = out.message
    for (const id of out.conversations) {
      const c = conversationContext(id)
      if (c) text += `\n\n${c}`
    }
    const first = await firstMessage('new', text)
    if (!first) return false
    setBusy(true)
    setError(null)
    rememberChoice(choice)
    const ok = await createWorkspace({ ...choice, ...first, project: chosen, worktree: tree, baseBranch: tree ? base : undefined, branchName: tree ? branchName : undefined })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
    } else setError(t('Could not create the workspace'))
    return ok
  }

  const hint = error ?? (busy ? t('Creating workspace…') : tree && chosen ? tf('A new worktree branched from {}', chosen.rootPath) : null)

  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
      <div className="flex flex-1 flex-col justify-center px-8 pb-16">
        {/* One column for everything: the title, the pickers, the composer and what is under it share edges. */}
        <div className="mx-auto flex w-full max-w-[600px] flex-col gap-3">
          <div className="flex items-center pb-2">
            <h1 className="flex-1 px-2 text-[20px] font-[450] tracking-tight">{t('What should we work on?')}</h1>
            <Button variant="ghost" size="sm" onClick={() => showPage('import', { tab: 'projects' })}>
              <Download />
              {t('Import projects')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={trigger} aria-label={t('Project')}>
                  <Folder className="size-[15px] text-muted-foreground" />
                  <span className="truncate">{chosen?.name ?? t('Choose a project')}</span>
                  <ChevronDown className="size-3.5 text-muted-foreground/70" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-[420px] min-w-64">
                <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Projects')}</DropdownMenuLabel>
                {list.map((p) => (
                  <DropdownMenuItem
                    key={p.id}
                    onSelect={() => {
                      setProject(p.id)
                      setWorktree(false)
                    }}
                    className="items-center gap-2.5"
                  >
                    {p.kind === 'git' ? <GitBranch /> : <Folder />}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{p.name}</span>
                      <span className="truncate text-[11.5px] text-muted-foreground">{tildify(p.rootPath)}</span>
                    </span>
                    <Check className={cn('size-4', p.id === project ? 'opacity-100' : 'opacity-0')} />
                  </DropdownMenuItem>
                ))}
                {list.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => void addProject()} className="gap-2.5">
                  <FolderOpen />
                  {t('Choose folder…')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {tree && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={cn(trigger, 'text-[13px] text-muted-foreground')}>
                    <GitBranch className="size-3.5" />
                    <span className="truncate">{base ? tf('From {}', base) : t('From default branch')}</span>
                    <ChevronDown className="size-3.5 opacity-70" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-[360px] min-w-56">
                  <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Start from')}</DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => setBase(undefined)}>
                    <span className="flex-1">{t('Default branch')}</span>
                    <Check className={cn('size-4', !base ? 'opacity-100' : 'opacity-0')} />
                  </DropdownMenuItem>
                  {branches.map((b) => (
                    <DropdownMenuItem key={b} onSelect={() => setBase(b)}>
                      <GitBranch />
                      <span className="flex-1 truncate">{b}</span>
                      <Check className={cn('size-4', base === b ? 'opacity-100' : 'opacity-0')} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {tree && (
              <input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder={t('New branch (optional)')}
                className="h-[30px] w-[200px] rounded-full border bg-card px-3 font-mono text-[13px] outline-none placeholder:text-muted-foreground/70 focus:border-ring/50"
              />
            )}
            <span className="flex-1" />
            {isGit && (
              <Segmented
                value={tree}
                onChange={setWorktree}
                options={[
                  { id: false, label: t('Local') },
                  { id: true, label: t('Worktree') },
                ]}
              />
            )}
          </div>
          <div>
            <Composer
              ctx={{ key: 'new', cwd: chosen?.rootPath, provider: choice.provider }}
              placeholder={t('What should the agent do?')}
              onSubmit={submit}
              busy={busy}
              autoFocus
              controls={<DraftPickers value={choice} onChange={setChoice} cwd={chosen?.rootPath} />}
            />
            <ComposerHint message={hint} error={!!error} />
            {providers.length === 0 && <ComposerHint message={t('Looking for Claude Code and Codex on this Mac…')} />}
          </div>
          <ChipPreview />
          <McpDialog />
        </div>
      </div>
    </div>
  )
}
