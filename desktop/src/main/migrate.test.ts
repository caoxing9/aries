import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { gitRunner, moveEarlierData, renameBundle } from './migrate'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aries-migrate-')))
  roots.push(dir)
  return dir
}

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const git = (...args: string[]): string =>
  execFileSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
const encode = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, '-')

describe('moveEarlierData', () => {
  it('moves ~/.sophon, the page data and what points into them', () => {
    const home = scratch()
    const appData = join(home, 'Library', 'Application Support')
    const old = join(home, '.sophon')
    const service = join(old, 'service')
    put(join(appData, 'dev.sophon.desktop', 'Local Storage', 'leveldb', 'CURRENT'), 'x')
    put(join(appData, 'dev.sophon.desktop', 'sophon-mcp.mjs'), '')
    // A conversation's worktree, as the service makes them.
    const repo = join(home, 'repo')
    mkdirSync(repo)
    git('-C', repo, 'init', '-q', '-b', 'main')
    git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one')
    mkdirSync(join(service, 'worktrees'), { recursive: true })
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'w1', join(service, 'worktrees', 'w1'))
    put(
      join(service, 'state.json'),
      JSON.stringify({
        workspaces: { w1: { workspaceDirectory: join(service, 'worktrees', 'w1') } },
        agents: { a: { labels: { 'sophon.pinned': '1', 'sophon.schedule-id': 's' } } },
      }),
    )
    put(join(service, 'timelines', 'a.jsonl'), `{"path":"${join(service, 'uploads', 'p.png')}"}\n`)
    put(
      join(service, 'config.json'),
      JSON.stringify({
        providers: {
          work: {
            extends: 'claude',
            description: 'Added by Sophon',
            env: { CLAUDE_CONFIG_DIR: join(home, '.claude-work') },
          },
          agy: { extends: 'antigravity', env: { GEMINI_HOME: join(home, '.sophon-antigravity-work') } },
        },
      }),
    )
    put(join(service, 'plugins', 'mine', '.sophon-plugin', 'plugin.json'), '{"id":"mine"}')
    put(join(service, 'sophon.pid'), '{}')
    put(join(old, 'spaces', 'lin', 'state.json'), '{}')
    put(join(old, 'hosts.json'), JSON.stringify({ hosts: [{ url: `space:${join(old, 'spaces', 'lin')}` }] }))
    put(join(old, 'sophon.log'), 'line')
    put(join(old, 'sophon-mcp.mjs'), '')
    // Claude Code's records of the worktree, in its folder and a provider's.
    put(join(home, '.claude', 'projects', encode(join(service, 'worktrees', 'w1')), 's.jsonl'), '{}')
    put(join(home, '.claude-work', 'projects', encode(join(service, 'worktrees', 'w1')), 't.jsonl'), '{}')
    // A side-by-side beta's: not this one's.
    put(
      join(home, '.claude', 'projects', encode(join(home, '.sophon-beta', 'service', 'worktrees', 'b')), 'b.jsonl'),
      '{}',
    )
    put(join(home, '.sophon-antigravity', 'antigravity-acp', 'sophon-auth.json'), '{}')
    put(join(home, '.sophon-antigravity-work', 'antigravity-acp', 'sophon-models.json'), '{}')

    const stopped: string[] = []
    const moved = moveEarlierData({
      home,
      appData,
      data: true,
      packaged: true,
      stop: (h) => stopped.push(h),
      git: gitRunner,
    })

    const now = join(home, '.aries')
    const newService = join(now, 'service')
    expect(moved).toContain(`${old} → ${now}`)
    expect(stopped).toEqual([service, join(old, 'spaces', 'lin')])
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(now, 'moving'))).toBe(false)
    expect(existsSync(join(appData, 'dev.aries.desktop', 'Local Storage', 'leveldb', 'CURRENT'))).toBe(true)
    expect(existsSync(join(appData, 'dev.aries.desktop', 'sophon-mcp.mjs'))).toBe(false)

    const state = readFileSync(join(newService, 'state.json'), 'utf8')
    expect(state).toContain(join(newService, 'worktrees', 'w1'))
    expect(state).not.toContain('.sophon')
    expect(JSON.parse(state).agents.a.labels).toEqual({ 'aries.pinned': '1', 'aries.schedule-id': 's' })
    expect(readFileSync(join(newService, 'timelines', 'a.jsonl'), 'utf8')).toContain(
      join(newService, 'uploads', 'p.png'),
    )
    expect(readFileSync(join(now, 'hosts.json'), 'utf8')).toContain(`space:${join(now, 'spaces', 'lin')}`)
    expect(readFileSync(join(newService, 'config.json'), 'utf8')).toContain('"Added by Aries"')

    // The worktree is one again, where it is now.
    expect(git('-C', join(newService, 'worktrees', 'w1'), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('w1')
    expect(git('-C', repo, 'worktree', 'list')).toContain(join(newService, 'worktrees', 'w1'))

    expect(existsSync(join(newService, 'plugins', 'mine', '.aries-plugin', 'plugin.json'))).toBe(true)
    expect(existsSync(join(newService, 'sophon.pid'))).toBe(false)
    expect(readFileSync(join(now, 'aries.log'), 'utf8')).toBe('line')
    expect(existsSync(join(now, 'sophon-mcp.mjs'))).toBe(false)

    expect(existsSync(join(home, '.claude', 'projects', encode(join(newService, 'worktrees', 'w1')), 's.jsonl'))).toBe(
      true,
    )
    expect(
      existsSync(join(home, '.claude-work', 'projects', encode(join(newService, 'worktrees', 'w1')), 't.jsonl')),
    ).toBe(true)
    expect(
      existsSync(join(home, '.claude', 'projects', encode(join(home, '.sophon-beta', 'service', 'worktrees', 'b')))),
    ).toBe(true)

    expect(existsSync(join(now, 'providers', 'antigravity', 'default', 'antigravity-acp', 'aries-auth.json'))).toBe(
      true,
    )
    expect(existsSync(join(home, '.sophon-antigravity'))).toBe(false)
    expect(existsSync(join(home, '.sophon-antigravity-work', 'antigravity-acp', 'aries-models.json'))).toBe(true)

    // Once: a second start finds nothing to do.
    expect(
      moveEarlierData({ home, appData, data: true, packaged: true, stop: (h) => stopped.push(h), git: gitRunner }),
    ).toEqual([])
    expect(stopped).toHaveLength(2)
  })

  it('finishes a move cut short', () => {
    const home = scratch()
    const now = join(home, '.aries')
    put(join(now, 'moving'), '')
    put(join(now, 'service', 'state.json'), JSON.stringify({ cwd: join(home, '.sophon', 'service', 'worktrees', 'w') }))
    moveEarlierData({ home, appData: join(home, 'app'), data: true, packaged: true, stop: () => {}, git: () => {} })
    expect(readFileSync(join(now, 'service', 'state.json'), 'utf8')).toContain(join(now, 'service', 'worktrees', 'w'))
    expect(existsSync(join(now, 'moving'))).toBe(false)
  })

  it('leaves both alone when ~/.aries is there already', () => {
    const home = scratch()
    put(join(home, '.sophon', 'hosts.json'), '{}')
    put(join(home, '.aries', 'hosts.json'), '{}')
    expect(
      moveEarlierData({ home, appData: join(home, 'app'), data: true, packaged: true, stop: () => {}, git: () => {} }),
    ).toEqual([])
    expect(existsSync(join(home, '.sophon', 'hosts.json'))).toBe(true)
  })
})

describe('renameBundle', () => {
  it('moves Sophon.app to Aries.app, unless one is there', () => {
    const dir = scratch()
    put(join(dir, 'Sophon.app', 'Contents', 'MacOS', 'Aries'), '')
    expect(renameBundle(join(dir, 'Sophon.app', 'Contents', 'MacOS', 'Aries'))).toBe(join(dir, 'Aries.app'))
    expect(existsSync(join(dir, 'Aries.app', 'Contents', 'MacOS', 'Aries'))).toBe(true)
    expect(renameBundle(join(dir, 'Aries.app', 'Contents', 'MacOS', 'Aries'))).toBeNull()
    put(join(dir, 'Sophon.app', 'Contents', 'MacOS', 'Aries'), '')
    expect(renameBundle(join(dir, 'Sophon.app', 'Contents', 'MacOS', 'Aries'))).toBeNull()
  })
})
