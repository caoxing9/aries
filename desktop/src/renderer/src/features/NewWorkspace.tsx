// The New workspace screen, laid out as Claude's new session: the project in
// a card in the middle (with sessions to import), the composer at the foot
// and, under it, where the agent works (this computer, the folder, a
// worktree or not) beside its model and mode. One request makes the
// workspace and starts its first agent. Scoped to a project already (its + and ⌘T), it is a blank
// conversation in that project: the project named above it, the composer
// at the foot.

import { openImportProjects } from './pages/dialogStore'
import { Check, ChevronDown, Download, Folder, FolderOpen, FolderPlus, GitBranch, Laptop, SquarePen, SquareTerminal } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { plural, t, tf } from '@/i18n'
import { type Project, projectOf } from '@/lib/model'
import { groups } from '@/lib/sidebar'
import { cn, tildify } from '@/lib/utils'
import { client, createWorkspace, failed, type NewAgentChoice, rememberChoice, setDraft, showPage, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { Composer, ComposerHint } from './agent/Composer'
import { DraftPickers, initialChoice } from './agent/pickers'
import { conversationContext, runNative } from './composer/actions'
import { ChipPreview } from './composer/bars'
import type { Outgoing } from './composer/doc'
import { McpDialog } from './composer/Mcp'
import { native } from './composer/slash'
import { clearAttachments, firstMessage } from './conversation/store'
import { useHosts } from './hosts/store'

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
    const ok = await createWorkspace({ ...choice, ...first, project: chosen, worktree: asWorktree, baseBranch })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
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

  const projectChip = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('Project')} data-testid="project-picker" className={CHIP}>
          <Folder className="size-[14px] shrink-0 text-muted-foreground" />
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[420px] min-w-[260px]">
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
        <DropdownMenuItem onSelect={() => void chooseFolder().then((p) => p && pick(p.id))}>
          <FolderOpen />
          {t('Choose folder…')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={openImportProjects}>
          <Download />
          {t('Import projects')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  // Under the composer, as Claude's: where the agent works (this computer, the folder, a worktree or not).
  const where = (
    <div className="flex min-w-0 flex-1 items-center gap-0.5" data-testid="new-workspace-where">
      <HostChip />
      {projectChip}
      {isGit && (
        <Tooltip>
          <TooltipTrigger asChild>
            <label className={cn(CHIP, 'cursor-default')}>
              <Checkbox checked={worktree} onCheckedChange={(on) => setWorktree(on === true)} aria-label={t('Worktree')} className="size-3.5" />
              <span>{t('Worktree')}</span>
            </label>
          </TooltipTrigger>
          <TooltipContent side="top">{t('Work in an isolated copy of the repository')}</TooltipContent>
        </Tooltip>
      )}
      {asWorktree && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t('Start from')} className={cn(CHIP, 'text-muted-foreground')}>
              <GitBranch className="size-[13px] shrink-0" />
              <span className="truncate font-mono text-[12px]">{baseBranch ?? t('Default branch')}</span>
              <ChevronDown className="size-3 shrink-0 opacity-70" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="max-h-[360px]">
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
    </div>
  )

  return (
    <div className="flex h-full flex-col" data-testid="new-workspace">
      <div className="drag flex h-10 shrink-0 items-center pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
        <span className="text-[13px] text-muted-foreground">{t('New workspace')}</span>
      </div>
      {/* In the middle, as Claude's: the project it starts in, the others near at hand, and sessions to bring in. */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-8">
        <h1 className="sr-only">{t('What should we work on?')}</h1>
        <div className="w-full max-w-[360px] overflow-hidden rounded-xl border bg-card" data-testid="start-projects">
          {list.length === 0 ? (
            <StartRow icon={<FolderPlus />} label={t('Choose folder…')} onClick={() => void chooseFolder().then((p) => p && pick(p.id))} />
          ) : (
            <>
              {[...(chosen ? [chosen] : []), ...list.filter((p) => p.id !== chosen?.id).slice(0, 3)].map((p) => (
                <StartRow key={p.id} icon={<Folder />} label={p.name} title={tildify(p.rootPath)} checked={p.id === chosen?.id} onClick={() => pick(p.id)} />
              ))}
              <StartRow icon={<FolderOpen />} label={t('Choose folder…')} muted onClick={() => void chooseFolder().then((p) => p && pick(p.id))} />
            </>
          )}
        </div>
        <ImportCard />
      </div>
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-1 px-8 pb-4">
        <Composer
          ctx={{ key: 'new', cwd: chosen?.rootPath, provider: choice.provider }}
          placeholder={t('What should the agent do?')}
          onSubmit={submit}
          busy={busy || !choice.provider}
          autoFocus
          left={where}
          controls={<DraftPickers value={choice} onChange={setChoice} cwd={chosen?.rootPath} />}
        />
        <ChipPreview />
        <McpDialog />
        <Hint error={error} text={busy ? t('Creating workspace…') : null} />
      </div>
    </div>
  )
}

/** The chips under the composer: quiet until pointed at. */
const CHIP =
  'flex h-7 min-w-0 max-w-[220px] shrink items-center gap-1.5 rounded-md px-2 text-[13px] text-foreground/85 outline-none hover:bg-accent data-[state=open]:bg-accent'

/** This computer, or the space or computer the app is connected to; another chosen from the menu. */
function HostChip() {
  const state = useHosts((s) => s.state)
  const all = [...(state?.spaces ?? []), ...(state?.hosts ?? [])]
  const current = all.find((h) => h.current)
  const name = !current || current.kind === 'mac' ? t('This computer') : current.name
  if (all.length <= 1) {
    return (
      <span className={cn(CHIP, 'hover:bg-transparent')}>
        <Laptop className="size-[14px] shrink-0 text-muted-foreground" />
        <span className="truncate">{name}</span>
      </span>
    )
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('Host')} className={CHIP}>
          <Laptop className="size-[14px] shrink-0 text-muted-foreground" />
          <span className="truncate">{name}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="min-w-[220px]">
        {all.map((h) => (
          <DropdownMenuItem key={h.id ?? 'mac'} onSelect={() => void window.sophon.hosts.switchTo(h.id)}>
            <span className="flex-1 truncate">{h.kind === 'mac' ? t('This computer') : h.name}</span>
            {h.current && <Check className="size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function StartRow({
  icon,
  label,
  title,
  checked,
  muted,
  onClick,
}: {
  icon: ReactNode
  label: string
  title?: string
  checked?: boolean
  muted?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'flex h-11 w-full items-center gap-2.5 px-4 text-left text-[14px] hover:bg-accent/60 [&+&]:border-t [&_svg]:size-4 [&_svg]:shrink-0',
        muted && 'text-muted-foreground',
      )}
    >
      <span className="text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {checked && <Check className="text-foreground" />}
    </button>
  )
}

/** "Import 121 sessions": the agents' sessions not in Sophon yet, as Claude offers its CLI's. */
function ImportCard() {
  const [count, setCount] = useState<number | null>(null)
  const conn = useApp((s) => s.conn.status)
  useEffect(() => {
    if (conn !== 'open') return
    let live = true
    client
      .request('fetch_recent_provider_sessions_request', { limit: 200 }, 60_000)
      .then((p) => live && setCount(Array.isArray(p.entries) ? p.entries.length : 0))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [conn])
  if (!count) return null
  return (
    <button
      type="button"
      onClick={() => showPage('import')}
      className="flex h-11 w-full max-w-[360px] items-center gap-2.5 rounded-xl border bg-card px-4 text-left text-[14px] hover:bg-accent/60"
      data-testid="start-import"
    >
      <SquareTerminal className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{count >= 200 ? t('Import sessions') : plural(count, 'Import {} session', 'Import {} sessions')}</span>
    </button>
  )
}
