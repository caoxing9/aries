// The New workspace screen, laid out as Claude's new session: the project in
// a card in the middle (with sessions to import), the composer at the foot
// and, under it, where the agent works (this computer, the folder, a
// worktree or not) beside its model and mode. One request makes the
// workspace and starts its first agent. A project's + and ⌘T open it with
// that project chosen, as Claude's do. Scoped to a project already (its + and ⌘T), it is a blank
// conversation in that project: the project named above it, the composer
// at the foot.

import { openImportProjects } from './pages/dialogStore'
import { openAddProject } from './pages/store'
import { dispatchMentionedModels } from './orchestration'
import {
  Check,
  ChevronDown,
  Download,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Laptop,
  SquareTerminal,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { plural, t, tf } from '@/i18n'
import { type DirectModelTarget, mentionChoice, mentionIssue, parseLeadingModelMentions } from '@aries/core/mentions'
import { type Project, projectOf, providerFamily } from '@aries/core/model'
import { NEW_FOLDER_PARENT, newFolderProject } from '@aries/core/newFolder'
import { groups } from '@aries/core/sidebar'
import { cn, tildify } from '@/lib/utils'
import {
  client,
  createWorkspace,
  failed,
  notify,
  type NewAgentChoice,
  rememberChoice,
  setDraft,
  showPage,
  useApp,
} from '@/store/app'
import { useLayout } from '@/store/layout'
import { useFitsExplorer } from './WorkspaceView'
import { Timeline } from './timeline/Timeline'
import { Composer, ComposerHint } from './agent/Composer'
import { DraftPickers, initialChoice } from './agent/pickers'
import { AdditionalDirsChip } from './agent/WhereChip'
import { conversationContext, runNative } from './composer/actions'
import { ChipPreview } from './composer/bars'
import type { Outgoing } from './composer/doc'
import { McpDialog } from './composer/Mcp'
import { native } from '@aries/core/slash'
import { attachmentsOf, clearAttachments, firstMessage, imagesJson, payloadOf } from './conversation/store'
import { AgentsOfChip, startOn, useAgentsOf, useLenders, useTrusted } from './hosts/borrow'
import { useHosts } from './hosts/store'
import { ProvidersOf } from './composer/providers'
import { setNewScreenProject, useFocus } from '@/store/focus'
import { refreshStatus, searchBranches, useReview } from './review/store'

/** The projects in the sidebar's order: the first is the one a new workspace starts in. */
function useProjectList(): Project[] {
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const order = useLayout((l) => l.projectOrder)
  const sort = useLayout((l) => l.organize.sort)
  return useMemo(
    () =>
      groups({ projects, workspaces, agents, order, sort })
        .flatMap((g) => (g.project ? [g.project] : []))
        .filter((p) => p.rootPath),
    [projects, workspaces, agents, order, sort],
  )
}

/** A folder chosen in the system's dialog, as a project (added when it is not one yet). */
async function chooseFolder(): Promise<Project | null> {
  const cwd = await window.aries.pickFolder()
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

export function NewWorkspace({ projectId }: { projectId?: string }) {
  const list = useProjectList()
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)

  const [project, setProject] = useState(projectId ?? list[0]?.id)
  // Worktree or not, as the last new conversation had it (Claude's keeps it too).
  const [worktree, setWorktreeState] = useState(() => localStorage.getItem(WORKTREE_KEY) === '1')
  const setWorktree = (on: boolean) => {
    setWorktreeState(on)
    localStorage.setItem(WORKTREE_KEY, on ? '1' : '0')
  }
  // The branch a worktree starts from, if one was picked; else the repository's main branch.
  const [base, setBase] = useState<string | undefined>(undefined)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  // Another computer's agent, on this folder here (`hosts/borrow`); its own choice of model, from what is there.
  const [agentsOf, setAgentsOf] = useState<string | null>(null)
  const lenders = useLenders()
  const lender = lenders.some((h) => h.id === agentsOf) ? agentsOf : null
  const lent = useAgentsOf(lender)
  const trusted = useTrusted(lender)
  const [lentChoice, setLentChoice] = useState<NewAgentChoice | null>(null)
  const theirs = useMemo(
    () => (lent ? (lentChoice ?? initialChoice(lent, lastChoice, trusted)) : null),
    [lent, lentChoice, lastChoice, trusted],
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Sent and on its way: the conversation shows at once, its message in it, while the workspace is made.
  const [sending, setSending] = useState<{ text: string; messageId: string } | null>(null)

  useEffect(() => {
    if (projectId) setProject(projectId)
  }, [projectId])
  // Focus mode: the project in focus is the one a new conversation goes in; and focus entered here takes this one.
  const focus = useFocus((s) => s.projectId)
  useEffect(() => {
    if (focus && projects[focus]) setProject(focus)
  }, [focus, projects])
  useEffect(() => {
    setNewScreenProject(project)
    return () => setNewScreenProject(undefined)
  }, [project])
  useEffect(() => {
    if ((!project || !projects[project]) && list[0]) setProject(list[0].id)
  }, [list, project, projects])
  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const chosen = project ? projects[project] : undefined
  // No project yet: the conversation gets a folder of its own in Documents/Aries, made as it is sent.
  const fresh = !chosen && list.length === 0
  const isGit = chosen?.kind === 'git'
  const asWorktree = worktree && isGit
  const main = useMainBranch(isGit ? chosen?.rootPath : undefined)
  const from = base ?? main

  const pick = (id: string) => {
    setProject(id)
    setBase(undefined)
  }

  // To another computer's agent: the words, and the conversations mentioned with theirs. It makes no files here to attach.
  const submitThere = async (host: string, out: Outgoing): Promise<boolean> => {
    if (!chosen) {
      setError(t('Choose a project first: the conversation runs in its folder'))
      return false
    }
    if (!theirs?.provider || busy) return false
    const { images, attachments } = payloadOf(attachmentsOf('new'))
    if (attachments.length) {
      notify(
        t("Another computer's agent takes pictures, but no other files yet: name the file in the project instead"),
        'error',
      )
      return false
    }
    const text = [out.message, ...out.conversations.map(conversationContext)].filter(Boolean).join('\n\n')
    if (!text.trim() && !images.length) return false
    setBusy(true)
    setError(null)
    const ok = await startOn(host, chosen.rootPath, {
      ...theirs,
      prompt: text,
      images: imagesJson(images),
      messageId: crypto.randomUUID(),
    })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
    }
    return ok
  }

  // The message as the composer makes it: one of Claude Code's interactive
  // commands is Aries's to do; the conversations mentioned go with their words.
  const submit = async (out: Outgoing): Promise<boolean> => {
    if (lender) return submitThere(lender, out)
    const command = out.attachments.length
      ? null
      : native(out.message, choice.provider ? providerFamily(choice.provider, useApp.getState().providers) : undefined)
    if (command) {
      void runNative(command, undefined, chosen?.rootPath, choice)
      return true
    }
    if (!chosen && !fresh) {
      setError(t('Choose a project first: the conversation runs in its folder'))
      return false
    }
    if (!choice.provider || busy) return false
    const allProviders = useApp.getState().providers
    const direct = parseLeadingModelMentions(out.message, allProviders)
    const attached = attachmentsOf('new')
    const issue = mentionIssue(direct, out.text, allProviders, attached, {
      singleTargetOnly: !!(attached.length || out.conversations.length),
    })
    if (issue) {
      notify(issue, 'error')
      return false
    }
    let activeChoice = choice
    let text = out.message
    let extraTargets: DirectModelTarget[] = []
    if (direct) {
      activeChoice = mentionChoice(choice, direct.targets[0], allProviders)
      if (!direct.prompt.trim() && out.conversations.length === 0 && out.attachments.length === 0) {
        setChoice(activeChoice)
        return true
      }
      text = direct.prompt
      extraTargets = direct.targets.slice(1)
    }
    for (const id of out.conversations) {
      const c = conversationContext(id)
      if (c) text = text ? `${text}\n\n${c}` : c
    }
    const first = await firstMessage('new', text)
    if (!first) return false
    setBusy(true)
    setError(null)
    setSending({ text: first.prompt, messageId: first.messageId })
    let target = chosen
    if (!target) {
      try {
        target = (await newFolderProject(client, text)) ?? undefined
      } catch (e) {
        failed(t('Could not make the folder'))(e)
      }
      if (!target) {
        setBusy(false)
        setSending(null)
        return false
      }
      const made = target
      useApp.setState((s) => ({ projects: { ...s.projects, [made.id]: made } }))
      setProject(made.id)
    }
    rememberChoice(activeChoice)
    const ok = await createWorkspace({
      ...activeChoice,
      ...first,
      project: target,
      worktree: asWorktree,
      baseBranch: asWorktree ? from : undefined,
    })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
      // What was typed meanwhile goes on in the conversation's own box.
      const typed = useApp.getState().drafts[STARTING_KEY]
      const view = useApp.getState().view
      if (typed?.trim() && view.kind === 'workspace' && view.agentId) setDraft(view.agentId, typed)
      setDraft(STARTING_KEY, '')
      if (extraTargets.length > 0 && view.kind === 'workspace' && view.agentId) {
        const created = useApp.getState().agents[view.agentId]
        if (created) void dispatchMentionedModels(created, extraTargets, first.prompt)
      }
    } else {
      // Not made: the page as it was, the message still in the box.
      setSending(null)
    }
    return ok
  }

  const label = chosen?.name ?? (fresh ? t('New folder') : t('Choose a project'))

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
        <DropdownMenuItem onSelect={() => openAddProject('create')}>
          <FolderPlus />
          {t('New project folder…')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={openImportProjects}>
          <Download />
          {t('Import projects')}
        </DropdownMenuItem>
        {chosen && isGit && (
          <>
            <DropdownMenuSeparator />
            <BranchMenu
              cwd={chosen.rootPath}
              base={worktree ? from : undefined}
              main={main}
              onPick={(branch) => {
                setBase(branch)
                setWorktree(true)
              }}
            />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  // Under the composer, as Claude's: where the agent works (this computer, the folder, a worktree or not).
  // A worktree starts from the folder's branch, or the one picked in the folder's menu (Branch ›).
  const where = (
    <div className="flex min-w-0 flex-1 items-center gap-0.5" data-testid="new-workspace-where">
      <HostChip />
      {projectChip}
      <AgentsOfChip
        value={lender}
        onChange={(host) => {
          setAgentsOf(host)
          setLentChoice(null)
        }}
        className={cn(CHIP, 'shrink-0')}
      />
      {isGit && !lender && (
        <Tooltip>
          <TooltipTrigger asChild>
            <label className={cn(CHIP, 'shrink-0 cursor-default whitespace-nowrap')}>
              <Checkbox
                checked={worktree}
                onCheckedChange={(on) => setWorktree(on === true)}
                aria-label={t('Worktree')}
                className="size-3.5"
              />
              <span className="truncate">{worktree && from ? tf('Worktree from {}', from) : t('Worktree')}</span>
            </label>
          </TooltipTrigger>
          <TooltipContent side="top">{t('Work in an isolated copy of the repository')}</TooltipContent>
        </Tooltip>
      )}
      {!lender && (
        <AdditionalDirsChip
          provider={choice.provider}
          cwd={chosen?.rootPath}
          dirs={choice.additionalDirectories ?? []}
          onChange={(additionalDirectories) => setChoice({ ...choice, additionalDirectories })}
        />
      )}
    </div>
  )

  const pickers =
    lent && theirs ? (
      <ProvidersOf value={lent}>
        <DraftPickers value={theirs} onChange={setLentChoice} />
      </ProvidersOf>
    ) : (
      <DraftPickers value={choice} onChange={setChoice} cwd={chosen?.rootPath} />
    )

  // The model and mode as they were chosen, under the box of the conversation being made (not to be changed now).
  if (sending) {
    return (
      <Starting
        text={sending.text}
        messageId={sending.messageId}
        controls={<div className="pointer-events-none flex items-center">{pickers}</div>}
      />
    )
  }

  return (
    <div className="flex h-full flex-col" data-testid="new-workspace">
      <div className="drag flex h-10 shrink-0 items-center pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
        <span className="text-[13px] text-muted-foreground">{t('New conversation')}</span>
      </div>
      {/* In the middle, as Claude's: the project it starts in, the others near at hand, and sessions to bring in. */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-8">
        <h1 className="sr-only">{t('What should we work on?')}</h1>
        <div className="w-full max-w-[360px] overflow-hidden rounded-xl border bg-card" data-testid="start-projects">
          {list.length === 0 ? (
            <>
              <StartRow
                icon={<FolderPlus />}
                label={tf('New folder in {}', NEW_FOLDER_PARENT)}
                title={t('A folder of its own, named from your first message')}
                checked
                onClick={() => {}}
              />
              <StartRow
                icon={<FolderOpen />}
                label={t('Choose folder…')}
                muted
                onClick={() => void chooseFolder().then((p) => p && pick(p.id))}
              />
            </>
          ) : (
            <>
              {[...(chosen ? [chosen] : []), ...list.filter((p) => p.id !== chosen?.id).slice(0, 3)].map((p) => (
                <StartRow
                  key={p.id}
                  icon={<Folder />}
                  label={p.name}
                  title={tildify(p.rootPath)}
                  checked={p.id === chosen?.id}
                  onClick={() => pick(p.id)}
                />
              ))}
              <StartRow
                icon={<FolderOpen />}
                label={t('Choose folder…')}
                muted
                onClick={() => void chooseFolder().then((p) => p && pick(p.id))}
              />
            </>
          )}
        </div>
        <ImportCard />
      </div>
      <div className="mx-auto flex w-full max-w-[calc(var(--content-width,868px)-48px)] flex-col gap-1 px-8 pb-4">
        <Composer
          ctx={{ key: 'new', cwd: chosen?.rootPath, provider: (theirs ?? choice).provider }}
          placeholder={t('What should the agent do?')}
          onSubmit={submit}
          busy={busy || !(theirs ?? choice).provider}
          autoFocus
          left={where}
          controls={pickers}
        />
        <ChipPreview />
        <McpDialog />
        <Hint error={error} text={busy ? t('Creating workspace…') : null} />
      </div>
    </div>
  )
}

const WORKTREE_KEY = 'aries.newWorkspace.worktree'

/** The draft of the box shown while a new conversation is being made. */
const STARTING_KEY = 'new:starting'

/**
 * A new conversation while its workspace is made (a worktree takes some
 * seconds): laid out as the conversation it becomes, the message sent in
 * it and the box at the foot, so sending goes straight to it.
 */
function Starting({ text, messageId, controls }: { text: string; messageId: string; controls: ReactNode }) {
  const timeline = useMemo(
    () => ({
      items: [{ kind: 'user' as const, text, messageId, at: new Date().toISOString() }],
      hasOlder: false,
      loading: false,
      loadingOlder: false,
    }),
    [text, messageId],
  )
  // The explorer beside it, as the workspace will have it, so the conversation does not move when it comes.
  const explorer = useLayout((l) => (l.explorerOpen ? l.rightWidth : 0))
  const fits = useFitsExplorer()
  const title = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l)
  return (
    <div className="flex h-full min-w-0" data-testid="new-workspace-starting">
      <div className="flex h-full min-w-0 flex-1 flex-col">
        <header className="drag flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
          <span className="min-w-0 truncate text-[14px] font-medium">{title ?? t('New conversation')}</span>
        </header>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={STARTING_KEY} timeline={timeline} running={false} />
          <div className="rail-gutter-6 relative mx-auto w-full max-w-(--content-width) pb-4">
            <Composer
              ctx={{ key: STARTING_KEY }}
              placeholder={t('Message the agent…')}
              onSubmit={() => false}
              busy
              autoFocus
              controls={controls}
            />
          </div>
        </div>
      </div>
      {fits && explorer > 0 && (
        <div className="drag h-full shrink-0 border-l border-border/80 bg-background" style={{ width: explorer }} />
      )}
    </div>
  )
}

/**
 * The repository's main branch, the one a new worktree starts from unless
 * another is picked (most work begins there, as in Claude's): the branch
 * the remote's HEAD names (`origin/main`), not the local `main`, which is
 * behind by whatever was merged since it was last pulled (the service
 * fetches the remote one as it makes the worktree); else `main` or
 * `master`; else the one the folder is on. Unknown until git has answered
 * (the folder's own branch is used meanwhile). Each is looked up by name:
 * the full list stops at 200, and a repository with many branches (every
 * worktree adds one) has `main` and `origin/main` past that.
 */
function useMainBranch(cwd?: string): string | undefined {
  const status = useReview((s) => (cwd ? s.status[cwd] : undefined))
  const [all, setAll] = useState<{ cwd: string; list: string[] } | null>(null)
  useEffect(() => {
    if (!cwd) return
    refreshStatus(cwd)
    let live = true
    Promise.all(['main', 'master'].map((name) => searchBranches(cwd, name)))
      .then((lists) => live && setAll({ cwd, list: lists.flat() }))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [cwd])
  const list = all && all.cwd === cwd ? all.list : null
  if (!cwd) return undefined
  // `origin/HEAD` names a branch that is there: no list needed to trust it.
  const remote = status?.baseRef
  if (remote) return remote
  if (!list || !status) return undefined
  return ['main', 'master'].find((b) => list.includes(b)) ?? status.branch
}

/**
 * The folder's branches, as Claude's (Branch ›): the one a worktree
 * starts from, the main branch unless another is picked, ticked; the main
 * branch first, its local copy next; searched as typed.
 */
function BranchMenu({
  cwd,
  base,
  main,
  onPick,
}: {
  cwd: string
  base?: string
  main?: string
  onPick: (branch: string) => void
}) {
  const current = useReview((s) => s.status[cwd]?.branch)
  const remote = useReview((s) => s.status[cwd]?.baseRef)
  // `main` beside `origin/main`: the local copy of the remote's main branch.
  const local = main && main === remote ? main.replace(/^[^/]+\//, '') : undefined
  const [query, setQuery] = useState('')
  const [branches, setBranches] = useState<string[] | null>(null)
  useEffect(() => refreshStatus(cwd), [cwd])
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      searchBranches(cwd, query.trim())
        .then((list) => live && setBranches(list))
        .catch(() => live && setBranches([]))
    }, 120)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [cwd, query])
  const shown = base ?? current
  // The main branch first, its local copy, then the one the folder is on, then the rest as git lists them.
  // Those three are put in when the search would show them but git's list stopped before them.
  const q = query.trim()
  const pinned = [main, local, current].filter((b): b is string => !!b && b.includes(q))
  const listed = branches && [...new Set([...pinned, ...branches])].sort((a, b) => rank(a) - rank(b))
  function rank(b: string): number {
    return b === main ? 0 : b === local ? 1 : b === current ? 2 : 3
  }
  const field = useRef<HTMLInputElement>(null)
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid="branch-menu">
        <GitBranch />
        <span className="flex-1">{t('Branch')}</span>
        {shown && <span className="max-w-[140px] truncate text-[12px] text-muted-foreground">{shown}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        className="w-72 p-0"
        onPointerEnter={() => field.current?.focus()}
        // What is typed goes to the search wherever the focus is in the list (the pointer over a branch takes it):
        // the menu's own jump-to-an-item by its first letter is not wanted here.
        onKeyDown={(e) => {
          if (e.target === field.current || e.metaKey || e.ctrlKey || e.altKey) return
          if (e.key.length === 1 || e.key === 'Backspace') {
            e.preventDefault()
            setQuery((q) => (e.key === 'Backspace' ? q.slice(0, -1) : q + e.key))
            field.current?.focus()
          }
        }}
      >
        <input
          ref={field}
          autoFocus
          // The pointer on it: the typing goes to it (the menu keeps the focus on its row otherwise).
          onPointerMove={() => document.activeElement !== field.current && field.current?.focus()}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          // The menu's own keys (typing to jump to an item) are not this field's.
          onKeyDown={(e) => {
            if (e.key !== 'Escape' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') e.stopPropagation()
          }}
          placeholder={t('Search branches…')}
          aria-label={t('Search branches…')}
          className="h-10 w-full border-b bg-transparent px-3.5 text-[13px] outline-none placeholder:text-muted-foreground"
        />
        <div className="scroll-thin max-h-[260px] overflow-y-auto p-1.5">
          {listed === null ? (
            <div className="px-2.5 py-2 text-[12px] text-muted-foreground">{t('Loading…')}</div>
          ) : listed.length === 0 ? (
            <div className="px-2.5 py-2 text-[12px] text-muted-foreground">{t('No branches found')}</div>
          ) : (
            listed.map((b) => (
              <DropdownMenuItem key={b} onSelect={() => onPick(b)} className="items-start">
                <span className="min-w-0 flex-1 break-all">{b}</span>
                {b === shown && <Check className="mt-0.5 size-4" />}
              </DropdownMenuItem>
            ))
          )}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** The chips under the composer: quiet until pointed at. */
const CHIP =
  'flex h-7 min-w-0 max-w-[220px] shrink items-center gap-1.5 rounded-full px-2 text-[13px] text-foreground/85 outline-none hover:bg-accent data-[state=open]:bg-accent'

/** This computer, or the space or computer the app is connected to; another chosen from the menu. */
function HostChip() {
  const state = useHosts((s) => s.state)
  const all = [...(state?.spaces ?? []), ...(state?.hosts ?? [])]
  const current = all.find((h) => h.current)
  const name = !current || current.kind === 'mac' ? t('This computer') : current.name
  if (all.length <= 1) {
    return (
      <span className={cn(CHIP, 'shrink-0 hover:bg-transparent')}>
        <Laptop className="size-[14px] shrink-0 text-muted-foreground" />
        <span className="truncate">{name}</span>
      </span>
    )
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('Host')} className={cn(CHIP, 'shrink-0')}>
          <Laptop className="size-[14px] shrink-0 text-muted-foreground" />
          <span className="truncate">{name}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="min-w-[220px]">
        {all.map((h) => (
          <DropdownMenuItem key={h.id ?? 'mac'} onSelect={() => void window.aries.hosts.switchTo(h.id)}>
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

/** "Import 121 sessions": the agents' sessions not in Aries yet, as Claude offers its CLI's. */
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
      <span className="min-w-0 flex-1 truncate">
        {count >= 200 ? t('Import sessions') : plural(count, 'Import {} session', 'Import {} sessions')}
      </span>
    </button>
  )
}
