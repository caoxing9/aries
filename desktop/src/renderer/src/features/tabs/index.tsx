import { lazy, type ReactNode, Suspense, useState } from 'react'
import { t, tf } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { WorkingMark } from '@/features/shell/Mark'
import { PullRequestPane } from '../github'
import { ConfirmDialog } from '../terminal/ConfirmDialog'
import { closeFile, fileKey, isDirty, useFiles } from '../terminal/files'
import { nameOf } from '../terminal/paths'
import { TabStrip as Strip, useHasTabs } from './TabStrip'
import { usePanes } from './store'

export { useHasTabs }

const FilePane = lazy(() => import('../terminal/FilePane').then((m) => ({ default: m.FilePane })))
const DiffPane = lazy(() => import('../review/DiffPane').then((m) => ({ default: m.DiffPane })))

const paneFallback = (
  <div className="flex flex-1 items-center justify-center text-muted-foreground">
    <WorkingMark className="size-5" />
  </div>
)

export function TabStrip(props: { workspace: Workspace; agentId?: string; drafting: boolean }) {
  const cwd = props.workspace.directory
  const [closing, setClosing] = useState<string | null>(null)
  const close = (path: string) => {
    if (isDirty(useFiles.getState().files[fileKey(cwd, path)])) setClosing(path)
    else closeFile(cwd, path)
  }
  return (
    <>
      <Strip {...props} onCloseFile={close} />
      <ConfirmDialog
        open={!!closing}
        onOpenChange={(open) => !open && setClosing(null)}
        title={tf('Close “{}” without saving?', closing ? nameOf(closing) : '')}
        description={t('What you changed since the last save will be lost.')}
        confirm={t('Discard changes')}
        onConfirm={() => closing && closeFile(cwd, closing)}
      />
    </>
  )
}

export function useWorkspacePane(workspace: Workspace | undefined): ReactNode | null {
  const pane = usePanes((s) => (workspace ? s.shown[workspace.directory] : undefined))
  if (!pane || !workspace) return null
  if (pane.kind === 'diff')
    return (
      <Suspense fallback={paneFallback}>
        <DiffPane key={pane.path ?? ''} workspace={workspace} path={pane.path} />
      </Suspense>
    )
  if (pane.kind === 'pr')
    return <PullRequestPane key={`${pane.repo}#${pane.number}`} workspace={workspace} pane={pane} />
  return (
    <Suspense fallback={paneFallback}>
      <FilePane key={pane.path} cwd={workspace.directory} path={pane.path} />
    </Suspense>
  )
}
