// A sidebar worth looking at, for the frame's parity screenshots: three
// projects (two git repositories and a plain folder), a workspace with two
// conversations (two rows), a worktree, a pinned workspace and one that
// waits for a permission. `request` is the harness's (a request straight to
// the service); `home` the throwaway HOME the projects go in.
//   import { seedFrame } from './seed-frame.mjs'
//   await seedFrame(t.request, t.home)

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function repo(dir, git = true) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${dir.split('/').pop()}\n`)
  if (!git) return
  const run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  try {
    run('rev-parse', '--git-dir')
    return
  } catch {}
  run('init', '-q', '-b', 'main')
  run('add', '.')
  run('-c', 'user.email=e2e@aries', '-c', 'user.name=e2e', 'commit', '-qm', 'init')
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function idle(request, ids, { allowPermission = [] } = {}) {
  for (let i = 0; i < 120; i++) {
    const { entries = [] } = await request('fetch_agents_request', { page: { limit: 200 } })
    const busy = entries
      .map((e) => e.agent ?? e)
      .filter((a) => ids.includes(a.id) && !allowPermission.includes(a.id))
      .filter((a) => a.status === 'running' || a.status === 'initializing')
    if (!busy.length) return
    await wait(500)
  }
}

export async function seedFrame(request, home) {
  const a = join(home, 'proj-a')
  const b = join(home, 'billing-api')
  const notes = join(home, 'notes')
  repo(a)
  repo(b)
  repo(notes, false)
  for (const cwd of [a, b, notes]) await request('project.add.request', { cwd })

  const agent = (cwd, prompt) => ({
    config: { provider: 'claude', cwd },
    labels: {},
    initialPrompt: prompt,
    clientMessageId: crypto.randomUUID(),
  })
  const create = (source, cwd, prompt) =>
    request('workspace.create.request', { idempotencyKey: crypto.randomUUID(), source, agent: agent(cwd, prompt) })

  // proj-a: its own folder with two conversations, and a worktree.
  const first = await create({ kind: 'directory', path: a }, a, 'Read the readme and explain the project')
  const workspaceA = first.workspace.id
  const second = await request('create_agent_request', {
    ...agent(a, 'Read the readme again, in short'),
    workspaceId: workspaceA,
  })
  const tree = await create(
    { kind: 'worktree', cwd: a, action: 'branch-off', branchName: 'fix-login' },
    a,
    'List the files of the login flow',
  )
  // billing-api: one conversation, pinned; and one waiting for a permission.
  const billing = await create({ kind: 'directory', path: b }, b, 'Read the readme of the billing service')
  await idle(request, [first.agent.id, second.agent.id, tree.agent.id, billing.agent.id])
  await request('workspace.pin.set.request', { workspaceId: billing.workspace.id, pinned: true })
  const asks = await create(
    { kind: 'worktree', cwd: b, action: 'branch-off', branchName: 'invoices' },
    b,
    'Create the invoice notes',
  )
  await idle(request, [asks.agent.id])
  return {
    projects: { a, b, notes },
    workspaces: { a: workspaceA, tree: tree.workspace.id, billing: billing.workspace.id, asks: asks.workspace.id },
    agents: {
      first: first.agent.id,
      second: second.agent.id,
      tree: tree.agent.id,
      billing: billing.agent.id,
      asks: asks.agent.id,
    },
  }
}
