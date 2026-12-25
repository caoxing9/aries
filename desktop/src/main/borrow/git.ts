import { execFile } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export interface Worktree {
  dir: string
  common: string
}

export async function worktreeOf(root: string): Promise<Worktree | null> {
  try {
    const said = /^gitdir: (.+)\n?$/.exec(await readFile(join(root, '.git'), 'utf8'))?.[1]
    if (!said) return null
    const dir = await realpath(resolve(root, said))
    const common = await realpath(resolve(dir, (await readFile(join(dir, 'commondir'), 'utf8')).trim()))
    const back = await realpath(resolve(dir, (await readFile(join(dir, 'gitdir'), 'utf8')).trim()))
    return dirname(dir) === join(common, 'worktrees') && back === join(root, '.git') ? { dir, common } : null
  } catch {
    return null
  }
}

function settings(root: string, pattern: string, env: NodeJS.ProcessEnv): Promise<[string, string][]> {
  return new Promise((done) => {
    const args = ['-C', root, 'config', '-z', '--get-regexp', pattern]
    execFile('git', args, { env, timeout: 5000 }, (error, out) =>
      done(
        error
          ? []
          : out
              .split('\0')
              .filter(Boolean)
              .map((line): [string, string] => {
                const at = line.indexOf('\n')
                return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)]
              }),
      ),
    )
  })
}

export async function identity(root: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const { 'user.name': name, 'user.email': email } = Object.fromEntries(
    await settings(root, '^user\\.(name|email)$', env),
  )
  return {
    ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
    ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
  }
}

const FLAGS = {
  push: /^(-u|--set-upstream|-f|--force|--force-with-lease|-d|--delete|--tags|--follow-tags|--atomic|-n|--dry-run|-v|--verbose|-q|--quiet|--porcelain|--no-verify)$/,
  fetch: /^(-p|--prune|--all|-t|--tags|--no-tags|--unshallow|--depth=\d+|-v|--verbose|-q|--quiet)$/,
}

export async function remoteCommand(command: string, root: string, env: NodeJS.ProcessEnv): Promise<string[] | null> {
  const [git, verb, ...rest] = command.trim().split(/ +/)
  if (git !== 'git' || (verb !== 'push' && verb !== 'fetch')) return null
  if (!rest.every((word) => /^[\w@%+=:,./-]+$/.test(word))) return null
  const named = rest.filter((word) => !word.startsWith('-'))
  if (!rest.every((word) => named.includes(word) || FLAGS[verb].test(word))) return null
  const remotes = (await settings(root, '^remote\\..*\\.url$', env)).map(([name]) => name.slice(7, -4))
  return remotes.includes(named[0] ?? 'origin') ? [verb, ...rest] : null
}

export const REMOTE_HINT =
  'git push and git fetch have the user’s sign-in only when each is run alone, as a command of its own, with a remote, branches and common flags. Instead of git pull: git fetch, then git merge or git rebase.'
