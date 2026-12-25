import { useEffect } from 'react'
import type { Workspace } from '@aries/core/model'
import { onServiceEvent } from '@/store/app'
import { refreshGit, refreshStatus } from './store'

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
