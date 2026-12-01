// The explorer's Files page, as the NSH app's (`explorer.rs` `files_view`):
// the workspace's tree, read again each time the page opens. A file opens
// as a tab of the workspace (`FilePane`), not in here.

import { useEffect } from 'react'
import type { Workspace } from '@sophon/core/model'
import { FileTree } from './FileTree'
import { loadDir, refreshTree, useFiles } from './files'
import { ROOT } from './paths'

export function FilesPanel({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  useEffect(() => {
    if (useFiles.getState().listings[cwd]?.[ROOT]) void refreshTree(cwd)
    else void loadDir(cwd, ROOT)
  }, [cwd])
  return (
    <div className="flex h-full min-h-0 flex-col" data-panel="files">
      <FileTree workspace={workspace} />
    </div>
  )
}
