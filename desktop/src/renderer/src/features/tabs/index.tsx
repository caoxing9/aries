// A workspace's tabs beside its conversation: the
// strip (`TabStrip`, shown while a file or a diff is open) and what shows
// in place of the conversation (`WorkspacePane`). The workspace view puts
// them in:
//
//   {useHasTabs(workspace) && <TabStrip workspace={workspace} agentId={agentId} drafting={drafting} onCloseFile={…} />}
//   {useWorkspacePane(workspace) ?? <the conversation />}
//
// `useWorkspaceTitle` says what its header names: the workspace while a
// file or diff shows, else the conversation.

import {} from 'lucide-react'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import { t, tf } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { WorkingMark } from '@/features/shell/Mark'
import { PullRequestPane } from '../github'
import { DiffPane } from '../review/DiffPane'
import { ConfirmDialog } from '../terminal/ConfirmDialog'
import { closeFile, fileKey, isDirty, useFiles } from '../terminal/files'
import { nameOf } from '../terminal/paths'
import { TabStrip as Strip, useHasTabs } from './TabStrip'
import { usePanes } from './store'

export { closePane, openCwd, showPane, usePanes } from './store'
export { useHasTabs }

// The editor (CodeMirror) stays out of the app's first load.
const FilePane = lazy(() => import('../terminal/FilePane').then((m) => ({ default: m.FilePane })))

/** The strip, asking before a file with unsaved changes is closed. */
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

/** The file, diff, or PR shown in place of the conversation; `null` while the conversation shows. */
export function useWorkspacePane(workspace: Workspace | undefined): ReactNode | null {
  const pane = usePanes((s) => (workspace ? s.shown[workspace.directory] : undefined))
  if (!pane || !workspace) return null
  if (pane.kind === 'diff') return <DiffPane key={pane.path ?? ''} workspace={workspace} path={pane.path} />
  if (pane.kind === 'pr')
    return <PullRequestPane key={`${pane.repo}#${pane.number}`} workspace={workspace} pane={pane} />
  return (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <WorkingMark className="size-5" />
        </div>
      }
    >
      <FilePane key={pane.path} cwd={workspace.directory} path={pane.path} />
    </Suspense>
  )
}

/** Whether a file or diff shows (the header then names the workspace, not the conversation). */
export function usePaneShown(workspace: Workspace | undefined): boolean {
  return usePanes((s) => !!workspace && !!s.shown[workspace.directory])
}
