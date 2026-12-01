// Code review and git, as the NSH app has them: the explorer's Changes page
// (⇧⌘D), the diff tabs it and ⌘P open, the scripts menu in the workspace's
// header, and git's commands in the palette (commit, push, pull, switch
// branch, stash, pull requests).

import { createElement } from 'react'
import { FileDiff } from 'lucide-react'
import { registerCommands, registerHeaderItem, registerPanel } from '@/lib/registry'
import { togglePanel } from '@/store/layout'
import { openCwd } from '../tabs/store'
import { ChangedFiles, openChangedFiles } from './ChangedFiles'
import { ChangesBadge, ChangesPanel } from './ChangesPanel'
import { ReviewDialogs } from './dialogs'
import { GitRefresh, ScriptsMenu } from './GitHeader'
import { prIsOpen } from './git'
import { type GitAction, openDialog, runGit, useReview } from './store'

const PANEL = 'changes'

registerPanel({
  id: PANEL,
  label: 'Changes',
  icon: createElement(FileDiff),
  placement: 'right',
  order: 10,
  component: ChangesPanel,
  badge: ChangesBadge,
  shortcut: '⇧⌘D',
})

registerHeaderItem({ id: 'review.scripts', slot: 'actions', order: 10, component: ScriptsMenu })
// Not things in the header: what keeps git's state fresh, and the dialogs git's commands open.
registerHeaderItem({ id: 'review.refresh', slot: 'actions', order: 999, component: GitRefresh })
registerHeaderItem({ id: 'review.dialogs', slot: 'actions', order: 1000, component: ReviewDialogs })
registerHeaderItem({ id: 'review.changed-files', slot: 'actions', order: 1001, component: ChangedFiles })

const inWorkspace = () => !!openCwd() && useReview.getState().status[openCwd() as string]?.isGit !== false
const git = (action: GitAction) => () => {
  const cwd = openCwd()
  if (cwd) void runGit(cwd, action)
}
const hasOpenPr = () => {
  const cwd = openCwd()
  return !!cwd && prIsOpen(useReview.getState().prs[cwd])
}
const toggleChanges = () => togglePanel(PANEL, 'right')

registerCommands([
  // The NSH app's, in its words.
  {
    id: 'review.changes',
    label: 'Show changes',
    group: 'Actions',
    shortcut: '⇧⌘D',
    keywords: ['diff', 'git'],
    run: toggleChanges,
    when: () => !!openCwd(),
  },
  {
    id: 'review.changed-files',
    label: 'Find a changed file',
    group: 'Actions',
    shortcut: '⌘P',
    keywords: ['diff', 'git'],
    run: openChangedFiles,
    when: () => !!openCwd(),
  },
  {
    id: 'review.commit',
    label: 'Commit all changes',
    group: 'Git',
    keywords: ['git'],
    run: () => {
      const cwd = openCwd()
      if (cwd) openDialog({ kind: 'commit', cwd })
    },
    when: inWorkspace,
  },
  { id: 'review.push', label: 'Push', group: 'Git', keywords: ['git'], run: git({ kind: 'push' }), when: inWorkspace },
  { id: 'review.pull', label: 'Pull', group: 'Git', keywords: ['git'], run: git({ kind: 'pull' }), when: inWorkspace },
  {
    id: 'review.branch',
    label: 'Switch branch…',
    group: 'Git',
    keywords: ['git', 'checkout'],
    run: () => {
      const cwd = openCwd()
      if (cwd) openDialog({ kind: 'branch', cwd })
    },
    when: inWorkspace,
  },
  { id: 'review.stash', label: 'Stash changes', group: 'Git', keywords: ['git'], run: git({ kind: 'stash' }), when: inWorkspace },
  { id: 'review.pop', label: 'Pop latest stash', group: 'Git', keywords: ['git', 'stash'], run: git({ kind: 'pop' }), when: inWorkspace },
  // An open pull request is merged; without one, one is made.
  {
    id: 'review.create-pr',
    label: 'Create pull request',
    group: 'Git',
    keywords: ['git', 'pr'],
    run: git({ kind: 'create-pr' }),
    when: () => inWorkspace() && !hasOpenPr(),
  },
  {
    id: 'review.squash-pr',
    label: 'Squash and merge',
    group: 'Git',
    keywords: ['git', 'pr'],
    run: git({ kind: 'merge-pr', method: 'squash' }),
    when: hasOpenPr,
  },
  {
    id: 'review.merge-pr',
    label: 'Merge pull request',
    group: 'Git',
    keywords: ['git', 'pr'],
    run: git({ kind: 'merge-pr', method: 'merge' }),
    when: hasOpenPr,
  },
])

// ⇧⌘D shows the Changes page or, shown, closes it; ⌘P finds a changed file.
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || !openCwd()) return
  const key = e.key.toLowerCase()
  if (e.shiftKey && key === 'd') {
    e.preventDefault()
    toggleChanges()
  } else if (!e.shiftKey && key === 'p') {
    e.preventDefault()
    openChangedFiles()
  }
})
