// The New workspace screen, as the NSH app's (`ui/desktop/new_workspace.rs`):
// a title, the project and the local or worktree choice, and the composer
// with its agent controls; one request makes the workspace and starts its
// first agent. Scoped to a project already (its + and ⌘T), it is a blank
// conversation in that project: the project named above it, the composer
// at the foot.

import { openImportProjects } from './pages/dialogStore'
import { Check, ChevronDown, Download, Folder, FolderOpen, GitBranch, SquarePen } from 'lucide-react'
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
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { type Project, projectOf } from '@/lib/model'
import { groups } from '@/lib/sidebar'
import { cn, tildify } from '@/lib/utils'
import { client, createWorkspace, failed, type NewAgentChoice, rememberChoice, setDraft, showNewWorkspace, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { Composer, ComposerHint } from './agent/Composer'
import { DraftPickers, initialChoice } from './agent/pickers'
import { conversationContext, runNative } from './composer/actions'
import { ChipPreview } from './composer/bars'
import type { Outgoing } from './composer/doc'
import { McpDialog } from './composer/Mcp'
import { native } from './composer/slash'
import { clearAttachments, firstMessage } from './conversation/store'

/** The form: a narrow, centred column (Claude's new chat). */
const WIDTH = 600

/** The projects in the sidebar's order: the first is the one a new workspace starts in. */
function useProjectList(): Project[] {
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const order = useLayout((l) => l.projectOrder)
  return useMemo(
    () =>
      groups({ projects, workspaces, agents, order })
        .flatMap((g) => (g.project ? [g.project] : []))
        .filter((p) => p.rootPath),
    [projects, workspaces, agents, order],
  )
}

/** A folder chosen in the system's dialog, as a project (added when it is not one yet). */
async function chooseFolder(): Promise<Project | null> {
  const cwd = await window.sophon.pickFolder()
  if (!cwd) return null
  const known = Object.values(useApp.getState().projects).find((p) => p.rootPath === cwd.replace(/\/+$/, ''))
  if (known) return known
  try {
    const payload = await client.request('project.add.request', { cwd })
    const project = projectOf(payload.project)
    if (project) useApp.setState((s) => ({ projects: { ...s.projects, [project.id]: project } }))
    return project
  } catch (error) {
    failed('Could not add the project')(error)
    return null
  }
}

/** A hint under the composer: what is under way, what the choice makes, or what went wrong. */
function Hint({ text, error }: { text?: string | null; error?: string | null }) {
  return <ComposerHint message={error ?? text} error={!!error} />
}

export function NewWorkspace({ projectId, scoped }: { projectId?: string; scoped?: boolean }) {
  const list = useProjectList()
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)

  const [project, setProject] = useState(projectId ?? list[0]?.id)
  const [worktree, setWorktree] = useState(false)
  const [baseBranch, setBaseBranch] = useState<string | undefined>()
  const [branchName, setBranchName] = useState('')
  const [branches, setBranches] = useState<string[]>([])
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (projectId) setProject(projectId)
  }, [projectId])
  useEffect(() => {
    if ((!project || !projects[project]) && list[0]) setProject(list[0].id)
  }, [list, project, projects])
  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const chosen = project ? projects[project] : undefined
  const isGit = chosen?.kind === 'git'
  const asWorktree = worktree && isGit && !scoped

  // A worktree's branches to start from.
  useEffect(() => {
    if (!asWorktree || !chosen) return
    let live = true
    client
      .request('branch_suggestions_request', { cwd: chosen.rootPath, query: '', limit: 60 })
      .then((p) => live && setBranches(Array.isArray(p.branches) ? p.branches.filter((b): b is string => typeof b === 'string') : []))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [asWorktree, chosen])

  const pick = (id: string) => {
    setProject(id)
    setWorktree(false)
    setBaseBranch(undefined)
  }

  // The message as the composer makes it: one of Claude Code's interactive
  // commands is Sophon's to do; the conversations mentioned go with their words.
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
    const ok = await createWorkspace({ ...choice, ...first, project: chosen, worktree: asWorktree, baseBranch, branchName })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
      setBranchName('')
    }
    return ok
  }

  const label = chosen?.name ?? t('Choose a project')
  const composer = (
    <>
      <Composer
        ctx={{ key: 'new', cwd: chosen?.rootPath, provider: choice.provider }}
        placeholder={t('What should the agent do?')}
        onSubmit={submit}
        busy={busy || !choice.provider}
        autoFocus
        controls={<DraftPickers value={choice} onChange={setChoice} cwd={chosen?.rootPath} />}
      />
      <ChipPreview />
      <McpDialog />
    </>
  )

  if (scoped && chosen) {
    return (
      <div className="flex h-full flex-col" data-testid="project-chat">
        <div className="drag flex h-10 shrink-0 items-center gap-2 pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
          <Folder className="size-3.5 text-muted-foreground" />
          <span className="text-[14px] font-medium">{chosen.name}</span>
          <span className="text-[14px] text-muted-foreground">{t('New conversation')}</span>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-2">
          <SquarePen className="size-[22px] text-muted-foreground/70" />
          <p className="text-[12px] text-muted-foreground">{tf('A new conversation in {}', chosen.name)}</p>
        </div>
        <div className="flex flex-col gap-1 px-8 pb-4">
          {composer}
          <Hint error={error} text={busy ? t('Creating workspace…') : null} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col" data-testid="new-workspace">
      <div className="drag h-10 shrink-0" />
      <div className="flex flex-1 flex-col justify-center px-8 pb-16">
        <div className="mx-auto flex w-full flex-col gap-3" style={{ maxWidth: WIDTH }}>
          {/* The title, and beside it the other way to begin: a session started outside Sophon. */}
          <div className="flex items-center pb-2">
            <h1 className="flex-1 px-2 text-[18px] font-[450]">{t('What should we work on?')}</h1>
            <Button variant="ghost" size="sm" onClick={openImportProjects}>
              <Download />
              {t('Import projects')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('Project')}
                  data-testid="project-picker"
                  className="flex h-[30px] max-w-[260px] items-center gap-1.5 rounded-full px-2 hover:bg-accent"
                >
                  <Folder className="size-[15px] shrink-0 text-muted-foreground" />
                  <span className="truncate text-[14px]">{label}</span>
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground/70" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-[420px] min-w-[260px]">
                <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Projects')}</DropdownMenuLabel>
                {list.map((p) => (
                  <DropdownMenuItem key={p.id} onSelect={() => pick(p.id)} className="items-start">
                    {p.kind === 'git' ? <GitBranch className="mt-0.5" /> : <Folder className="mt-0.5" />}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{p.name}</span>
                      <span className="truncate text-[11.5px] text-muted-foreground">{tildify(p.rootPath)}</span>
                    </span>
                    {p.id === project && <Check className="mt-0.5 size-4" />}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() =>
                    void chooseFolder().then((p) => {
                      if (p) {
                        pick(p.id)
                        showNewWorkspace(p.id)
                      }
                    })
                  }
                >
                  <FolderOpen />
                  {t('Choose folder…')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {asWorktree && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="flex h-[30px] items-center gap-1.5 rounded-full px-2.5 text-[13px] hover:bg-accent">
                    <GitBranch className="size-3.5 text-muted-foreground" />
                    {baseBranch ? tf('From {}', baseBranch) : t('From default branch')}
                    <ChevronDown className="size-3.5 text-muted-foreground/70" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-[360px]">
                  <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Start from')}</DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => setBaseBranch(undefined)}>
                    <span className="flex-1">{t('Default branch')}</span>
                    {!baseBranch && <Check className="size-4" />}
                  </DropdownMenuItem>
                  {branches.map((b) => (
                    <DropdownMenuItem key={b} onSelect={() => setBaseBranch(b)}>
                      <GitBranch />
                      <span className="flex-1 truncate">{b}</span>
                      {baseBranch === b && <Check className="size-4" />}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {asWorktree && (
              <Input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder={t('New branch (optional)')}
                className="h-[30px] w-[200px] rounded-full font-mono text-[12px]"
              />
            )}
            <div className="flex-1" />
            {isGit && (
              <Segmented
                value={worktree}
                onChange={(w) => setWorktree(w)}
                className={cn('h-8 *:data-[slot=toggle-group-item]:h-7')}
                options={[
                  { id: false, label: t('Local') },
                  { id: true, label: t('Worktree') },
                ]}
              />
            )}
          </div>
          {composer}
          <div className="pt-1">
            <Hint
              error={error}
              text={busy ? t('Creating workspace…') : asWorktree && chosen ? tf('A new worktree branched from {}', tildify(chosen.rootPath)) : null}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
