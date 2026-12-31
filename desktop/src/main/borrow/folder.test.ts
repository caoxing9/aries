import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Folder, isSecret, lendable } from './folder'
import { remoteCommand } from './git'
import { canRun, run, runRemote } from './sandbox'

let base: string
let root: string
let folder: Folder

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aries-folder-')))
  root = join(base, 'web')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(base, 'web-other'))
  writeFileSync(join(base, 'secret.txt'), 'secret')
  writeFileSync(join(base, 'web-other', 'x.txt'), 'beside')
  writeFileSync(join(root, 'src', 'a.ts'), 'one\ntwo\nthree\n')
  folder = await Folder.at(root)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('a folder used from another computer', () => {
  it('reads, writes, edits, lists and searches its files', async () => {
    expect(await folder.read({ path: 'src/a.ts' })).toBe('1\tone\n2\ttwo\n3\tthree\n')
    expect(await folder.read({ path: 'src/a.ts', offset: 2, limit: 1 })).toContain('2\ttwo\n(3 lines')
    expect(await folder.write({ path: 'new/deep/b.ts', content: 'b' })).toBe('Made new/deep/b.ts')
    expect(await folder.write({ path: 'src/a.ts', content: 'x x' })).toBe('Wrote src/a.ts')
    await expect(folder.edit({ path: 'src/a.ts', old: 'x', new: 'y' })).rejects.toThrow('2 times')
    await folder.edit({ path: 'src/a.ts', old: 'x', new: '$&', all: true })
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('$& $&')
    expect(await folder.list({})).toBe('new/\n  deep/\nsrc/\n  a.ts')
    expect(await folder.search({ text: '$&' })).toBe('src/a.ts:1: $& $&')
  })

  it('uses nothing outside it, by name or through a link', async () => {
    symlinkSync(base, join(root, 'up'))
    symlinkSync(join(base, 'secret.txt'), join(root, 'link'))
    symlinkSync(join(base, 'made-by-link'), join(root, 'dangling'))
    for (const path of [
      '../secret.txt',
      'src/../../secret.txt',
      join(base, 'secret.txt'),
      '../web-other/x.txt',
      'up/secret.txt',
      'up/new.txt',
      'link',
      'dangling',
      'a\0b',
    ]) {
      await expect(folder.read({ path }), path).rejects.toThrow('own files')
      await expect(folder.write({ path, content: 'x' }), path).rejects.toThrow('own files')
    }
    expect(readFileSync(join(base, 'secret.txt'), 'utf8')).toBe('secret')
    expect(existsSync(join(base, 'made-by-link'))).toBe(false)
    expect(await folder.search({ text: 'secret' })).toBe('Nothing found')
  })

  it('writes nothing that runs here by itself later', async () => {
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
    for (const path of [
      '.git/hooks/post-commit',
      '.GIT/config',
      '.claude/settings.json',
      'sub/.vscode/tasks.json',
      '.mcp.json',
      '.claude/skills/x/.git/config',
      'node_modules/x/.git/config',
    ])
      await expect(folder.write({ path, content: 'x' }), path).rejects.toThrow('not written from another computer')
    for (const path of ['.claude/skills/x/SKILL.md', '.agents/skills/x/SKILL.md', 'node_modules/x/.vscode/a.json'])
      expect(await folder.write({ path, content: 'x' })).toBe(`Made ${path}`)
  })

  it('is never the home folder, and knows a secret by its name', () => {
    expect(lendable(homedir())).toBe(false)
    expect(lendable('/')).toBe(false)
    expect(lendable(join(homedir(), 'code'))).toBe(true)
    expect(['.env', '.env.local', 'k/id_rsa', 'a.pem'].every(isSecret)).toBe(true)
    expect(['.env.example', 'env.ts', 'keys.ts'].some(isSecret)).toBe(false)
  })
})

describe.runIf(canRun())('a command from another computer', () => {
  const go = (command: string, more: Partial<Parameters<typeof run>[0]> = {}) =>
    run({ command, root, cwd: root, network: false, secrets: false, timeout: 20, env: process.env, ...more })
  const git = (at: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.y', '-C', at, ...args], { encoding: 'utf8' })

  it('works in the folder, and says how it ended', async () => {
    expect(await go('cat a.ts; echo made > b.ts; exit 3', { cwd: join(root, 'src') })).toBe(
      'Exit code 3\none\ntwo\nthree',
    )
    expect(readFileSync(join(root, 'src', 'b.ts'), 'utf8')).toBe('made\n')
  })

  it('neither changes nor reads what is outside', async () => {
    const at = join(base, 'secret.txt')
    expect(await go(`cat ${at}`)).toMatch(/not permitted/)
    expect(await go(`echo x > ${at}`)).toMatch(/not permitted/)
    expect(await go(`ln -s ${at} l; cat l; echo x > l`)).toMatch(/not permitted[\s\S]*not permitted/)
    expect(await go(`ls ${homedir()}`)).toMatch(/not permitted/)
    expect(readFileSync(at, 'utf8')).toBe('secret')
    process.env.ARIES_TEST_SECRET = 'tell-no-one'
    expect(await go('env')).not.toContain('tell-no-one')
    delete process.env.ARIES_TEST_SECRET
  })

  it('leaves git working but not its hooks, by any way round', async () => {
    execFileSync('git', ['init', '-q', root])
    git(root, 'config', 'user.name', 'The User')
    git(root, 'config', 'user.email', 'user@example.com')
    expect(await go(`git add -A && git commit -qm first && git log --format='%an %ce %s'`)).toBe(
      'Exit code 0\nThe User user@example.com first',
    )
    await go('mkdir -p .git/hooks; echo x > .git/hooks/post-commit')
    await go('git config core.hooksPath evil')
    await go('mkdir -p fake/hooks; echo x > fake/hooks/post-commit; mv .git old; mv fake .git')
    await go('mkdir fake2; echo x > fake2/post-commit; rm -rf .git/hooks; mv fake2 .git/hooks')
    await go('mkdir .Claude; echo x > .Claude/settings.json')
    await go('mkdir -p evil/hooks; echo ../evil > .git/commondir')
    expect(existsSync(join(root, '.git/commondir'))).toBe(false)
    expect(existsSync(join(root, '.git/hooks/post-commit'))).toBe(false)
    expect(existsSync(join(root, '.git/HEAD'))).toBe(true)
    expect(readFileSync(join(root, '.git/config'), 'utf8')).not.toContain('evil')
    expect(existsSync(join(root, '.Claude'))).toBe(false)
  })

  it('reads files with secrets only when allowed, by any way round', async () => {
    writeFileSync(join(root, '.env'), 'KEY=tell-no-one')
    writeFileSync(join(root, '.env.example'), 'KEY=')
    mkdirSync(join(root, 'node_modules/certs'), { recursive: true })
    writeFileSync(join(root, 'node_modules/certs/ca.pem'), 'public')
    for (const way of [
      'cat .env',
      'cat .ENV',
      'mv .env a; cat a',
      'ln .env b; cat b',
      'ln -s .env c; cat c',
      'cp -c .env d; cat d',
      'mv .env node_modules/e; cat node_modules/e',
      'mv .env .env.example; cat .env.example',
      'tar cf - . | strings',
    ])
      expect(await go(way), way).not.toContain('tell-no-one')
    expect(await go('cat .env', { network: true })).not.toContain('tell-no-one')
    expect(await go('cat .env.example node_modules/certs/ca.pem')).toMatch(/^Exit code 0/)
    expect(await go('cat .env', { secrets: true })).toContain('tell-no-one')
  })

  it('changes nothing when it may only read, by any way round', async () => {
    const kept = {
      'src/a.ts': 'one\ntwo\nthree\n',
      '.env.example': 'KEY=',
      'node_modules/dep/index.js': 'as it was',
      '.gitignore': 'dist\n',
    }
    mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
    for (const [path, text] of Object.entries(kept)) writeFileSync(join(root, path), text)
    for (const path of Object.keys(kept))
      for (const way of [
        `rm -f ${path}`,
        `mv ${path} moved`,
        `mv ${path} $HOME/moved`,
        `echo x >> ${path}`,
        `ln ${path} $HOME/linked && echo x >> $HOME/linked`,
        `ln ${path} linked`,
        `chmod 000 ${path}`,
      ])
        await go(way, { readOnly: true })
    await go('touch made; mkdir -p node_modules/made; cp -c src/a.ts cloned', { readOnly: true })
    for (const [path, text] of Object.entries(kept)) expect(readFileSync(join(root, path), 'utf8'), path).toBe(text)
    expect(readdirSync(root).sort()).toEqual(['.env.example', '.gitignore', 'node_modules', 'src'])
    expect(readdirSync(join(root, 'node_modules'))).toEqual(['dep'])
    expect(await go('cat src/a.ts; echo x > $HOME/x; cat $HOME/x', { readOnly: true })).toBe(
      'Exit code 0\none\ntwo\nthree\nx',
    )
  }, 30_000)

  it('has git in a worktree, but neither its hooks nor the other worktrees', async () => {
    const main = join(base, 'main')
    const other = join(base, 'other')
    execFileSync('git', ['init', '-q', main])
    git(main, 'commit', '-q', '--allow-empty', '-m', 'start')
    git(main, 'worktree', 'add', '-q', join(base, 'tree'))
    git(main, 'worktree', 'add', '-q', other)
    const tree = { root: join(base, 'tree'), cwd: join(base, 'tree') }
    expect(await go('echo x > x && git add x && git commit -qm there && git status --short', tree)).toBe('Exit code 0')
    expect(git(main, 'log', '-1', '--format=%s', 'tree')).toBe('there\n')
    const at = join(main, '.git')
    for (const path of [
      'hooks/pre-commit',
      'config',
      'commondir',
      'worktrees/tree/commondir',
      'worktrees/tree/gitdir',
      'worktrees/tree/config.worktree',
      'worktrees/other/HEAD',
    ])
      expect(await go(`echo x > ${join(at, path)}`, tree), path).toMatch(/not permitted/)
    expect(await go(`mv ${at}/worktrees/tree ${at}/moved`, tree)).toMatch(/not permitted/)
    expect(await go(`echo x > ${main}/x`, tree)).toMatch(/not permitted/)
    writeFileSync(join(root, '.git'), `gitdir: ${at}/worktrees/other\n`)
    expect(await go(`cat ${at}/config`)).toMatch(/not permitted/)
  })

  it('pushes and fetches as the user, and writes nowhere else', async () => {
    execFileSync('git', ['init', '-q', '--bare', join(base, 'far.git')])
    const taken = createServer()
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const port = (taken.address() as { port: number }).port
    await new Promise((resolve) => taken.close(resolve))
    const options = ['--reuseaddr', '--listen=127.0.0.1', `--port=${port}`, '--export-all', '--enable=receive-pack']
    const far = spawn('git', ['daemon', ...options, `--base-path=${base}`], { stdio: 'ignore', detached: true })
    try {
      execFileSync('git', ['init', '-q', '-b', 'main', root])
      git(root, 'remote', 'add', 'origin', `git://127.0.0.1:${port}/far.git`)
      git(root, 'commit', '-q', '--allow-empty', '-m', 'start')
      const hook = join(root, '.git/hooks/pre-push')
      mkdirSync(join(root, '.git/hooks'), { recursive: true })
      writeFileSync(hook, `#!/bin/sh\ntouch ${base}/hooked\n`, { mode: 0o755 })
      const how = { root, cwd: root, timeout: 20, env: process.env }
      const remote = async (command: string) => runRemote((await remoteCommand(command, root, process.env))!, how)
      let said = ''
      for (let i = 0; !said.startsWith('Exit code 0') && i < 30; i++) {
        said = await remote('git push -u origin main')
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(said).toMatch(/^Exit code 0/)
      expect(git(join(base, 'far.git'), 'log', '-1', '--format=%s', 'main')).toBe('start\n')
      expect(git(root, 'config', 'branch.main.remote')).toBe('origin\n')
      expect(existsSync(join(base, 'hooked'))).toBe(false)
      expect(await remote('git fetch')).toMatch(/^Exit code 0/)
      for (const to of [join(base, 'secret.txt'), 'config', '../src/a.ts']) {
        const settings = readFileSync(join(root, '.git/config'), 'utf8')
        await go(`ln -sf ${to} .git/FETCH_HEAD`)
        await remote('git fetch origin main')
        expect(readFileSync(join(base, 'secret.txt'), 'utf8')).toBe('secret')
        expect(readFileSync(join(root, '.git/config'), 'utf8')).toBe(settings)
        expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('one\ntwo\nthree\n')
      }
      await go('mkdir -p .git/remotes; echo "URL: /tmp/x" > .git/remotes/evil')
      for (const command of [
        'git push evil main',
        'git push /tmp/x main',
        'git push origin main; id',
        'git push origin $(id)',
        'git push --receive-pack=id origin main',
        'git fetch --upload-pack=id origin',
        'git -c core.sshCommand=id push origin',
        'git push --exec=id',
        'git push\nid',
        'git pull',
      ])
        expect(await remoteCommand(command, root, process.env), command).toBe(null)
    } finally {
      process.kill(-far.pid!)
    }
  }, 30_000)

  it('has the network only when allowed, and never other apps', async () => {
    const server = createServer((s) => s.end('hi'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const knock = `nc -w 2 127.0.0.1 ${port}`
    expect(await go(knock)).not.toContain('hi')
    expect(await go(knock, { network: true })).toContain('hi')
    server.close()
    expect(await go('osascript -e \'tell application "Finder" to count windows\'')).not.toMatch(/^Exit code 0/)
    expect(await go('open -a Calculator', { network: true })).not.toMatch(/^Exit code 0/)
    expect(await go('pbpaste; security find-generic-password -s x; launchctl list')).not.toMatch(/^Exit code 0/)
    expect(await go(`kill -0 ${process.pid}`)).not.toMatch(/^Exit code 0/)
  })

  it('ends in time, when stopped, and with all it started', async () => {
    const began = Date.now()
    expect(await go('sleep 30', { timeout: 1 })).toBe('Stopped after 1 s')
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 200)
    expect(await go('sleep 30', { signal: stop.signal })).toBe('Stopped')
    expect(await go('(sleep 3; echo late > late) & echo now')).toBe('Exit code 0\nnow')
    expect(Date.now() - began).toBeLessThan(6000)
    const long = await go('yes | head -c 500000')
    expect(long.length).toBeLessThan(70_000)
    expect(long).toContain('left out')
  })
})
