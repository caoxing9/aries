import { describe, expect, it } from 'vitest'
import type { Workspace } from '@aries/core/model'
import { newConversationPlace } from './newPlace'

const ws = (over: Partial<Workspace>): Workspace => ({
  id: 'w',
  projectId: 'p',
  projectName: 'aries',
  projectRoot: '/repo',
  name: '',
  directory: '/repo',
  kind: 'local_checkout',
  status: '',
  additions: 0,
  deletions: 0,
  activityAt: '',
  pinned: false,
  archiving: false,
  scripts: [],
  ...over,
})

describe('newConversationPlace', () => {
  it('stays in a checkout or a folder', () => {
    const home = ws({ id: 'home' })
    expect(newConversationPlace(home, { home })).toEqual({ workspaceId: 'home' })
    const dir = ws({ id: 'dir', kind: 'directory', projectId: 'q' })
    expect(newConversationPlace(dir, { dir })).toEqual({ workspaceId: 'dir' })
  })

  it('goes from a worktree back to its project’s own folder', () => {
    const tree = ws({ id: 'tree', kind: 'worktree', directory: '/wt/1' })
    const other = ws({ id: 'other', kind: 'worktree', directory: '/wt/2' })
    const elsewhere = ws({ id: 'elsewhere', projectId: 'q', projectRoot: '/q', directory: '/q' })
    const copy = ws({ id: 'copy', kind: 'checkout', directory: '/copy' })
    const home = ws({ id: 'home', directory: '/repo/' })
    expect(newConversationPlace(tree, { tree, other, elsewhere, copy, home })).toEqual({ workspaceId: 'home' })
    expect(newConversationPlace(tree, { tree, other, elsewhere, copy })).toEqual({ workspaceId: 'copy' })
  })

  it('starts in the project when it has no checkout open', () => {
    const tree = ws({ id: 'tree', kind: 'worktree', directory: '/wt/1' })
    const gone = ws({ id: 'gone', archiving: true })
    expect(newConversationPlace(tree, { tree, gone })).toEqual({ projectId: 'p' })
  })
})
