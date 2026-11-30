// Code review and git: the Changes panel (⇧⌘D), git's branch menu, the
// pull request badge and the scripts menu in the workspace header, and
// git's commands in the palette.

import { createElement } from 'react'
import { FileDiff } from 'lucide-react'
import { registerCommands, registerHeaderItem, registerPanel } from '@/lib/registry'
import { openPanel, togglePanel } from '@/store/layout'
import { useApp } from '@/store/app'
import { ChangesBadge, ChangesPanel } from './ChangesPanel'
import { ReviewDialogs } from './dialogs'
import { BranchMenu, PullRequestBadge, ScriptsMenu } from './GitHeader'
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

registerHeaderItem({ id: 'review.branch', slot: 'branch', order: 10, component: BranchMenu })
registerHeaderItem({ id: 'review.scripts', slot: 'actions', order: 10, component: ScriptsMenu })
registerHeaderItem({ id: 'review.pr', slot: 'actions', order: 20, component: PullRequestBadge })
// Not a thing in the header: the dialogs git's menus and commands open.
registerHeaderItem({ id: 'review.dialogs', slot: 'actions', order: 1000, component: ReviewDialogs })

/** The open workspace's folder, when one is open. */
function openCwd(): string | undefined {
  const { view, workspaces } = useApp.getState()
  return view.kind === 'workspace' ? workspaces[view.workspaceId]?.directory : undefined
}

const inWorkspace = () => !!openCwd() && useReview.getState().status[openCwd() as string]?.isGit !== false
const git = (action: GitAction) => () => {
  const cwd = openCwd()
  if (cwd) void runGit(cwd, action)
}
const hasOpenPr = () => {
  const cwd = openCwd()
  return !!cwd && prIsOpen(useReview.getState().prs[cwd])
}

registerCommands([
  {
    id: 'review.changes',
    label: 'Show changes',
    group: 'Git',
    shortcut: '⇧⌘D',
    keywords: ['diff', 'review', 'git'],
    run: () => openPanel(PANEL, 'right'),
    when: () => !!openCwd(),
  },
  {
    id: 'review.commit',
    label: 'Commit all changes…',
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
  {
    id: 'review.create-pr',
    label: 'Create pull request',
    group: 'Git',
    keywords: ['git', 'pr', 'github'],
    run: git({ kind: 'create-pr' }),
    when: () => inWorkspace() && !hasOpenPr(),
  },
  {
    id: 'review.squash-pr',
    label: 'Squash and merge pull request',
    group: 'Git',
    keywords: ['git', 'pr', 'github'],
    run: git({ kind: 'merge-pr', method: 'squash' }),
    when: hasOpenPr,
  },
  {
    id: 'review.merge-pr',
    label: 'Merge pull request',
    group: 'Git',
    keywords: ['git', 'pr', 'github'],
    run: git({ kind: 'merge-pr', method: 'merge' }),
    when: hasOpenPr,
  },
])

// ⇧⌘D: the Changes panel, as in the NSH app.
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey || e.key.toLowerCase() !== 'd') return
  if (!openCwd()) return
  e.preventDefault()
  togglePanel(PANEL, 'right')
})
