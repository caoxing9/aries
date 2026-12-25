import { MoreHorizontal, Pencil, Settings2, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t } from '@/i18n'
import { type Project, projectOf } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { client, failed, showNewWorkspace, useApp } from '@/store/app'
import { openDialog } from './dialogStore'
import { openProjectSettings } from './store'

export function rememberProject(project: Project): void {
  useApp.setState((s) => ({ projects: { ...s.projects, [project.id]: project } }))
}

export function renameProject(projectId: string, name: string): void {
  client
    .request('project.rename.request', { projectId, customName: name })
    .then((p) => {
      const project = projectOf(p.project)
      if (project) rememberProject(project)
    })
    .catch(failed(t('Could not rename the project')))
}

export function removeProject(projectId: string): void {
  useApp.setState((s) => {
    const { [projectId]: _gone, ...projects } = s.projects
    return { projects }
  })
  client.request('project.remove.request', { projectId }).catch(failed(t('Could not remove the project')))
}

export async function createProjectFolder(parent: string, name: string): Promise<boolean> {
  try {
    const payload = await client.request('project.create_directory.request', { parentPath: parent, name })
    const project = projectOf(payload.project)
    if (project) {
      rememberProject(project)
      showNewWorkspace(project.id)
    }
    return true
  } catch (error) {
    failed(t('Could not make the folder'))(error)
    return false
  }
}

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
