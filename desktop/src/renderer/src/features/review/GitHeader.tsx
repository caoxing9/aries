// Keeps git's status and open pull request fresh while a workspace is open.
// Project scripts and branch/PR shortcuts live inside the Summary popover.

import { useEffect } from 'react'
import type { Workspace } from '@aries/core/model'
import { onServiceEvent } from '@/store/app'
import { refreshGit, refreshStatus } from './store'

/** Keeps the workspace's git state fresh: on opening, on focus, when the record says the tree moved. Draws nothing. */
export function GitRefresh({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  useEffect(() => {
    refreshGit(cwd, true)
    const onFocus = () => refreshGit(cwd)
    window.addEventListener('focus', onFocus)
    const off = onServiceEvent('workspace_update', (p) => {
      const w = p.workspace as { id?: string } | undefined
      if (w?.id === workspace.id) refreshStatus(cwd)
    })
    return () => {
      window.removeEventListener('focus', onFocus)
      off()
    }
  }, [cwd, workspace.id])
  return null
}
