import { FolderGit2, FolderPlus, GitBranch, HardDrive } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Picker } from '@/components/picker'
import { cn, tildify } from '@/lib/utils'
import { addProject, createWorkspace, type NewAgentChoice, rememberChoice, setDraft, useApp } from '@/store/app'
import { Composer } from './agent/Composer'
import { clearAttachments, firstMessage } from './conversation/store'
import { DraftPickers, initialChoice } from './agent/pickers'
import { ImportLink } from './pages'

/** A workspace and its first conversation, in one go. */
export function NewWorkspace({ projectId }: { projectId?: string }) {
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const draft = useApp((s) => s.drafts.new ?? '')
  const list = useMemo(() => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)), [projects])

  const [project, setProject] = useState(projectId ?? list[0]?.id)
  const [worktree, setWorktree] = useState(false)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)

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
  const canWorktree = chosen?.kind === 'git'

  const submit = async () => {
    if (!chosen || !choice.provider) return
    const first = await firstMessage('new', draft)
    if (!first) return
    setBusy(true)
    rememberChoice(choice)
    const ok = await createWorkspace({ ...choice, ...first, project: chosen, worktree: worktree && canWorktree })
    setBusy(false)
    if (ok) {
      setDraft('new', '')
      clearAttachments('new')
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-[14vh]">
        <div className="w-full max-w-[680px]">
          <h1 className="mb-7 text-center font-serif text-[30px] tracking-tight text-foreground/90">What are we building?</h1>

          {list.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed p-10 text-center">
              <p className="text-[13.5px] text-muted-foreground">Agents work inside a folder. Add one to begin.</p>
              <Button variant="ghost" onClick={() => void addProject()}>
                <FolderPlus />
                Add project
              </Button>
            </div>
          ) : (
            <>
              <div className="mb-2.5 flex flex-wrap items-center gap-1">
                <Picker
                  label="Project"
                  icon={<FolderGit2 />}
                  value={project}
                  options={list.map((p) => ({ id: p.id, label: p.name, description: tildify(p.rootPath) }))}
                  onChange={setProject}
                />
                <div className="ml-1 flex h-7 items-center rounded-md bg-muted p-0.5">
                  <SegButton on={!worktree || !canWorktree} onClick={() => setWorktree(false)} icon={<HardDrive />}>
                    Local
                  </SegButton>
                  <SegButton
                    on={worktree && canWorktree}
                    disabled={!canWorktree}
                    onClick={() => setWorktree(true)}
                    icon={<GitBranch />}
                    title={canWorktree ? 'A new branch in its own worktree' : 'Not a git repository'}
                  >
                    Worktree
                  </SegButton>
                </div>
                <Button variant="ghost" size="sm" className="ml-auto text-muted-foreground" onClick={() => void addProject()}>
                  <FolderPlus />
                  Add project
                </Button>
                <ImportLink />
              </div>
              <Composer
                value={draft}
                onChange={(text) => setDraft('new', text)}
                onSubmit={() => void submit()}
                busy={busy || !choice.provider}
                autoFocus
                placeholder="Describe the task…"
                context={{ key: 'new', cwd: chosen?.rootPath, provider: choice.provider }}
                toolbar={<DraftPickers value={choice} onChange={setChoice} />}
              />
              {providers.length === 0 && (
                <p className="mt-3 text-center text-[12.5px] text-muted-foreground">Looking for Claude Code and Codex on this Mac…</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function SegButton({
  on,
  children,
  icon,
  ...props
}: { on: boolean; icon: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        'flex h-6 items-center gap-1 rounded-[5px] px-2 text-[12px] disabled:opacity-40 [&_svg]:size-3.5',
        on ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
      )}
      {...props}
    >
      {icon}
      {children}
    </button>
  )
}
