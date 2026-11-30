// Pull requests on GitHub through this Mac's `gh` (`src/main/github.ts`):
// the inbox (`showPage('inbox')`, from the sidebar's "…" menu, "Pull
// requests") and one pull request's page (`openPullRequest`).

import { GitPullRequest } from 'lucide-react'
import { registerCommands, registerPage } from '@/lib/registry'
import { InboxPage } from './Inbox'
import { PullRequestPage } from './PullRequest'

registerPage({ id: 'inbox', label: 'Pull requests', icon: <GitPullRequest />, component: InboxPage })
registerPage({ id: 'pull-request', label: 'Pull request', icon: <GitPullRequest />, component: PullRequestPage })

// The pull request page needs one: not a place of its own in the palette.
registerCommands([{ id: 'page.pull-request', label: 'Pull request', run: () => {}, when: () => false }])

export { openInbox, openPullRequest, useInboxUnseen } from './store'
