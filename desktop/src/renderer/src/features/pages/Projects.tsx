// Projects: adding one (an existing folder, or a new one made for it), and
// each project's menu in the sidebar: settings (its `sophon.json`), rename,
// show in Finder, remove from Sophon.

import { FileCog, FolderOpen, FolderPlus, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { type Project, projectOf } from '@/lib/model'
import { registerCommands } from '@/lib/registry'
import { cn, tildify } from '@/lib/utils'
import { addProject, client, failed, notify, showNewWorkspace, useApp } from '@/store/app'
import { openAddProject, openProjectSettings, usePages } from './store'
import { Confirm, ErrorLine, Input, inputClass, Modal, Segmented, Spinner } from '@/components/blocks'
import { Textarea } from '@/components/ui/textarea'

type Json = Record<string, unknown>

function remember(project: Project): void {
  useApp.setState((s) => ({ projects: { ...s.projects, [project.id]: project } }))
}

export function renameProject(projectId: string, name: string): void {
  client
    .request('project.rename.request', { projectId, customName: name })
    .then((p) => {
      const project = projectOf(p.project)
      if (project) remember(project)
    })
    .catch(failed('Could not rename the project'))
}

export function removeProject(projectId: string): void {
  // Gone from the list at once; the service's `project.update` agrees.
  useApp.setState((s) => {
    const { [projectId]: _gone, ...projects } = s.projects
    return { projects }
  })
  client.request('project.remove.request', { projectId }).catch(failed('Could not remove the project'))
}

/** A new folder in `parent`, as a project; its New workspace page opens. */
export async function createProjectFolder(parent: string, name: string): Promise<boolean> {
  try {
    const payload = await client.request('project.create_directory.request', { parentPath: parent, name })
    const project = projectOf(payload.project)
    if (project) {
      remember(project)
      showNewWorkspace(project.id)
    }
    return true
  } catch (error) {
    failed('Could not make the folder')(error)
    return false
  }
}

/** The parent folder of the projects added last: where a new one most likely goes. */
function usualParent(projects: Record<string, Project>): string {
  const roots = Object.values(projects).map((p) => p.rootPath.replace(/\/[^/]+\/?$/, ''))
  const counts = new Map<string, number>()
  for (const r of roots) if (r) counts.set(r, (counts.get(r) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

// ---------------------------------------------------------------------------

/** The menu on a project's row in the sidebar. */
export function ProjectMenu({ project, className }: { project: Project; className?: string }) {
  const [renaming, setRenaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost"
            size="icon-xs"
            title="Project actions"
            className={cn('text-muted-foreground opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100', className)}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => showNewWorkspace(project.id)}>
            <Plus />
            New workspace
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => openProjectSettings(project)}>
            <FileCog />
            Project settings
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void window.sophon.revealPath(project.rootPath)}>
            <FolderOpen />
            Show in Finder
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
            <Trash2 />
            Remove from Sophon
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PromptDialog
        open={renaming}
        onOpenChange={setRenaming}
        title="Rename project"
        initial={project.name}
        onSubmit={(name) => renameProject(project.id, name)}
      />
      <Confirm
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${project.name}?`}
        about={
          <>
            Its workspaces leave the sidebar with it. The folder <span className="font-mono text-[12px]">{tildify(project.rootPath)}</span> and
            its files stay as they are; add it again any time.
          </>
        }
        confirm="Remove"
        onConfirm={() => removeProject(project.id)}
      />
    </>
  )
}

/** Add project: an existing folder, or a new one. */
function AddProjectDialog() {
  const tab = usePages((s) => s.addProject)
  const projects = useApp((s) => s.projects)
  const [mode, setMode] = useState<'open' | 'create'>('open')
  const [parent, setParent] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!tab) return
    setMode(tab)
    setName('')
    setParent((p) => p || usualParent(projects))
  }, [tab, projects])

  const close = () => usePages.setState({ addProject: null })
  const pickParent = async () => {
    const folder = await window.sophon.pickFolder()
    if (folder) setParent(folder)
  }
  const create = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!parent || !name.trim() || busy) return
    setBusy(true)
    const ok = await createProjectFolder(parent, name.trim())
    setBusy(false)
    if (ok) close()
  }

  return (
    <Modal
      open={!!tab}
      onOpenChange={(open) => !open && close()}
      title="Add project"
      about="Agents work inside a project's folder."
      width={480}
      footer={
        mode === 'open' ? (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button variant="ghost"
             
              onClick={() => {
                close()
                void addProject()
              }}
            >
              <FolderOpen />
              Choose folder…
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button variant="ghost" disabled={!parent || !name.trim() || busy} onClick={() => void create()}>
              {busy ? <Spinner className="size-3.5 text-primary-foreground" /> : <FolderPlus />}
              Create
            </Button>
          </>
        )
      }
    >
      <Segmented
        value={mode}
        onChange={setMode}
        className="mb-4"
        options={[
          { id: 'open', label: 'Existing folder' },
          { id: 'create', label: 'New folder' },
        ]}
      />
      {mode === 'open' ? (
        <p className="pb-2 text-[13px] leading-relaxed text-muted-foreground">
          Pick a folder on this Mac; Sophon lists it with your projects. A git repository can have workspaces of their own branches.
        </p>
      ) : (
        <form onSubmit={(e) => void create(e)} className="flex flex-col gap-3 pb-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-muted-foreground">Where it goes</span>
            <div className="flex gap-2">
              <div className={cn(inputClass, 'flex items-center truncate font-mono text-[12px] text-muted-foreground')} title={parent}>
                {parent ? tildify(parent) : 'Choose a folder'}
              </div>
              <Button variant="outline" onClick={() => void pickParent()}>
                Choose…
              </Button>
            </div>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-muted-foreground">Folder name</span>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="my-project" />
          </label>
        </form>
      )}
    </Modal>
  )
}

/** A project's settings: its `sophon.json`, edited as JSON and saved only if no one changed it meanwhile. */
function ProjectSettingsDialog() {
  const project = usePages((s) => s.projectSettings)
  const [text, setText] = useState<string | null>(null)
  const [saved, setSaved] = useState('')
  const [revision, setRevision] = useState<unknown>(null)
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)

  const load = (root: string) => {
    setText(null)
    setError(undefined)
    client
      .request('read_project_config_request', { repoRoot: root })
      .then((p) => {
        if (p.ok !== true) throw new Error(errorText(p))
        const shown = JSON.stringify((p.config as Json | null) ?? {}, null, 2)
        setText(shown)
        setSaved(shown)
        setRevision(p.revision ?? null)
      })
      .catch((e: Error) => setError(e.message))
  }
  useEffect(() => {
    if (project) load(project.rootPath)
  }, [project])

  const parseError = useMemo(() => {
    if (text === null) return undefined
    try {
      const v = JSON.parse(text)
      return v && typeof v === 'object' && !Array.isArray(v) ? undefined : 'The settings are a JSON object: { … }'
    } catch (e) {
      return `Not valid JSON: ${(e as Error).message}`
    }
  }, [text])

  const close = () => openProjectSettings(null)
  const save = async () => {
    if (!project || text === null || parseError) return
    setSaving(true)
    try {
      const p = await client.request('write_project_config_request', {
        repoRoot: project.rootPath,
        config: JSON.parse(text),
        expectedRevision: revision,
      })
      if (p.ok !== true) throw new Error(errorText(p))
      setRevision(p.revision ?? null)
      setSaved(text)
      notify('Project settings saved')
      close()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={!!project}
      onOpenChange={(open) => !open && close()}
      title={project ? `${project.name} settings` : 'Project settings'}
      about={
        <>
          <span className="font-mono text-[12px]">sophon.json</span> in the project's folder: its setup and scripts, shared with whoever
          works in it.
        </>
      }
      width={620}
      footer={
        <>
          {project && (
            <Button variant="ghost" className="mr-auto text-muted-foreground" onClick={() => void window.sophon.revealPath(`${project.rootPath}/sophon.json`)}>
              <FolderOpen />
              Show in Finder
            </Button>
          )}
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button variant="ghost" disabled={text === null || !!parseError || text === saved || saving} onClick={() => void save()}>
            {saving && <Spinner className="size-3.5 text-primary-foreground" />}
            Save
          </Button>
        </>
      }
    >
      {error && <ErrorLine message={error} onRetry={project ? () => load(project.rootPath) : undefined} className="mb-3" />}
      {text === null && !error ? (
        <div className="flex h-60 items-center justify-center">
          <Spinner />
        </div>
      ) : (
        text !== null && (
          <>
            <Textarea
              value={text}
              spellCheck={false}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void save()
                } else if (e.key === 'Tab') {
                  e.preventDefault()
                  const el = e.currentTarget
                  const at = el.selectionStart
                  setText(`${text.slice(0, at)}  ${text.slice(el.selectionEnd)}`)
                  requestAnimationFrame(() => el.setSelectionRange(at + 2, at + 2))
                }
              }}
              className={cn(inputClass, 'selectable h-72 resize-none py-2 font-mono text-[12px] leading-relaxed', parseError && 'border-destructive/50')}
            />
            <p className={cn('mt-1.5 h-4 text-[11.5px]', parseError ? 'text-destructive' : 'text-muted-foreground')}>
              {parseError ?? (text === saved ? 'Saved' : 'Not saved yet · ⌘S saves')}
            </p>
          </>
        )
      )}
    </Modal>
  )
}

function errorText(p: Json): string {
  const e = p.error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && typeof (e as Json).message === 'string') return (e as Json).message as string
  return 'The service could not do it'
}

/** The project dialogs, mounted once. */
export function ProjectDialogs() {
  return (
    <>
      <AddProjectDialog />
      <ProjectSettingsDialog />
    </>
  )
}

registerCommands([
  { id: 'project.add', label: 'Add project…', group: 'Projects', shortcut: '⇧⌘O', keywords: ['folder', 'open'], run: () => openAddProject('open') },
  { id: 'project.create', label: 'New project folder…', group: 'Projects', keywords: ['folder', 'create'], run: () => openAddProject('create') },
])
