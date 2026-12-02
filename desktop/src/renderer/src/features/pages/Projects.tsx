// Projects: adding one (an existing folder, or a new one made for it), and
// each project's menu in the sidebar: settings (its `aries.json`), rename,
// show in Finder, remove from Aries.

import { Folder, FolderOpen, FolderPlus, MoreHorizontal, Pencil, Settings2, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { type Project, projectOf } from '@aries/core/model'
import { registerCommands } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { addProject, client, failed, showNewWorkspace, useApp } from '@/store/app'
import { Actions, HostFolders, hostHome, onThisMac, Sheet } from './dialogs'
import { openDialog } from './dialogStore'
import { openAddProject, openProjectSettings, usePages } from './store'
import { Input, Segmented, Spinner } from '@/components/blocks'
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
    .catch(failed(t('Could not rename the project')))
}

export function removeProject(projectId: string): void {
  // Gone from the list at once; the service's `project.update` agrees.
  useApp.setState((s) => {
    const { [projectId]: _gone, ...projects } = s.projects
    return { projects }
  })
  client.request('project.remove.request', { projectId }).catch(failed(t('Could not remove the project')))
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
    failed(t('Could not make the folder'))(error)
    return false
  }
}

// ---------------------------------------------------------------------------

/** The menu on a project's row in the sidebar: its settings, a new name, and leaving Aries. */
export function ProjectMenu({ project, className }: { project: Project; className?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t('Project actions')}
          aria-label={t('Project actions')}
          className={cn(
            'text-muted-foreground opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100',
            className,
          )}
        >
          <MoreHorizontal className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => openProjectSettings(project)}>
          <Settings2 />
          {t('Project settings')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openDialog({ kind: 'renameProject', id: project.id, name: project.name })}>
          <Pencil />
          {t('Rename')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => removeProject(project.id)}>
          <Trash2 />
          {t('Remove from Aries')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The home folder on this Mac: where the service keeps its home (`~/.aries/service`), else as the projects' paths show it. */
async function localHome(): Promise<string> {
  const e = await window.aries.endpoint().catch(() => null)
  const kept = e?.ok ? /^(.+)\/\.aries\/service\/?$/.exec(e.endpoint.home)?.[1] : undefined
  if (kept) return kept
  for (const p of Object.values(useApp.getState().projects)) {
    const h = /^\/(Users|home)\/[^/]+/.exec(p.rootPath)?.[0]
    if (h) return h
  }
  return '/'
}

/** Add project: an existing folder (this Mac's through the system's dialog, another computer's browsed here), or a new one. */
function AddProjectDialog() {
  const tab = usePages((s) => s.addProject)
  const [mode, setMode] = useState<'open' | 'create'>('open')
  const [parent, setParent] = useState('')
  const [name, setName] = useState('')
  const [choosing, setChoosing] = useState(false)
  const local = onThisMac()

  useEffect(() => {
    if (!tab) return
    setMode(tab)
    setName('')
    setChoosing(false)
    if (local) void localHome().then(setParent)
    else setParent(hostHome())
  }, [tab, local])

  const close = () => usePages.setState({ addProject: null })
  const add = (cwd: string) => {
    close()
    client
      .request('project.add.request', { cwd })
      .then((payload) => {
        const project = projectOf(payload.project)
        if (project) {
          remember(project)
          showNewWorkspace(project.id)
        }
      })
      .catch(failed('Could not add the project'))
  }
  const pickParent = async () => {
    if (!local) return setChoosing(true)
    const folder = await window.aries.pickFolder()
    if (folder) setParent(folder)
  }
  const create = () => {
    if (!parent || !name.trim()) return
    void createProjectFolder(parent, name.trim())
    close()
  }

  return (
    <Sheet open={!!tab} onOpenChange={(open) => !open && close()} title={t('Add project')} width={520}>
      <Segmented
        value={mode}
        onChange={setMode}
        className="self-start"
        options={[
          { id: 'open', label: t('Existing folder') },
          { id: 'create', label: t('New folder') },
        ]}
      />
      {choosing ? (
        <HostFolders
          confirm="Use “{}”"
          onPick={(path) => {
            setParent(path)
            setChoosing(false)
          }}
        />
      ) : mode === 'open' && !local ? (
        <div className="flex flex-col gap-3">
          <p className="text-[13px] text-muted-foreground">
            {t('Pick a folder on the connected computer; Aries lists it with your projects')}
          </p>
          <HostFolders confirm="Add “{}”" onPick={add} />
        </div>
      ) : mode === 'open' ? (
        <div className="flex flex-col gap-3">
          <p className="text-[13px] text-muted-foreground">
            {t('Pick a folder on this computer; Aries lists it with your projects')}
          </p>
          <Actions onCancel={close}>
            <Button
              onClick={() => {
                close()
                void addProject()
              }}
            >
              <FolderOpen />
              {t('Choose folder…')}
            </Button>
          </Actions>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            create()
          }}
        >
          <div className="flex items-center gap-2">
            <Folder className="size-[15px] shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground" title={parent}>
              {parent}
            </span>
            <Button type="button" variant="outline" size="sm" onClick={() => void pickParent()}>
              {t('Change…')}
            </Button>
          </div>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Folder name')} />
          <Actions onCancel={close}>
            <Button type="submit" disabled={!name.trim()}>
              <FolderPlus />
              {t('Create')}
            </Button>
          </Actions>
        </form>
      )}
    </Sheet>
  )
}

/** A project's settings: its `aries.json`, edited as JSON and saved only if no one changed it meanwhile. */
function ProjectSettingsDialog() {
  const project = usePages((s) => s.projectSettings)
  const [text, setText] = useState<string | null>(null)
  const [revision, setRevision] = useState<unknown>(null)
  const [error, setError] = useState<string>()

  const load = (root: string) => {
    setText(null)
    setError(undefined)
    client
      .request('read_project_config_request', { repoRoot: root })
      .then((p) => {
        if (p.ok !== true) throw new Error(errorText(p))
        setText(JSON.stringify((p.config as Json | null) ?? {}, null, 2))
        setRevision(p.revision ?? null)
      })
      .catch((e: Error) => setError(e.message))
  }
  useEffect(() => {
    if (project) load(project.rootPath)
  }, [project])

  const close = () => openProjectSettings(null)
  const save = async () => {
    if (!project || text === null) return
    let config: unknown
    try {
      config = JSON.parse(text)
    } catch (e) {
      setError(tf('Not valid JSON: {}', (e as Error).message))
      return
    }
    try {
      const p = await client.request('write_project_config_request', {
        repoRoot: project.rootPath,
        config,
        expectedRevision: revision,
      })
      if (p.ok !== true) throw new Error(errorText(p))
      setRevision(p.revision ?? null)
      close()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <Sheet
      open={!!project}
      onOpenChange={(open) => !open && close()}
      title={project ? `${project.name} · aries.json` : ''}
      width={680}
    >
      <p className="text-[13px] text-muted-foreground">
        {t('Setup and teardown scripts, services and other project settings, saved in the project')}
      </p>
      {text === null && !error ? (
        <div className="flex h-[360px] items-center justify-center">
          <Spinner />
        </div>
      ) : (
        text !== null && (
          <Textarea
            value={text}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value)
              setError(undefined)
            }}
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
            className="selectable h-[360px] resize-none rounded-lg py-2 font-mono text-[12.5px] leading-relaxed"
          />
        )
      )}
      {error && <p className="text-[13px] text-destructive">{error}</p>}
      <Actions onCancel={close}>
        <Button disabled={text === null} onClick={() => void save()}>
          {t('Save')}
        </Button>
      </Actions>
    </Sheet>
  )
}

function errorText(p: Json): string {
  const e = p.error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && typeof (e as Json).message === 'string') return (e as Json).message as string
  return t('The service could not do it')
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
  {
    id: 'project.add',
    label: 'Add project…',
    group: 'Projects',
    shortcut: '⇧⌘O',
    keywords: ['folder', 'open'],
    run: () => openAddProject('open'),
  },
  {
    id: 'project.create',
    label: 'New project folder…',
    group: 'Projects',
    keywords: ['folder', 'create'],
    run: () => openAddProject('create'),
  },
])
