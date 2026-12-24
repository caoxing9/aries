import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { canRun, run } from './sandbox'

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
    // `$&` is text like any other.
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
    ])
      await expect(folder.write({ path, content: 'x' }), path).rejects.toThrow('not written from another computer')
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
    run({ command, root, cwd: root, network: false, timeout: 20, path: process.env.PATH ?? '/usr/bin:/bin', ...more })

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
    const git = 'git -c user.name=a -c user.email=a@b.c'
    expect(await go(`git add -A && ${git} commit -qm first && git log --oneline`)).toMatch(/^Exit code 0\n\w+ first/)
    await go('mkdir -p .git/hooks; echo x > .git/hooks/post-commit')
    await go('git config core.hooksPath evil')
    await go('mkdir -p fake/hooks; echo x > fake/hooks/post-commit; mv .git old; mv fake .git')
    await go('mkdir fake2; echo x > fake2/post-commit; rm -rf .git/hooks; mv fake2 .git/hooks')
    await go('mkdir .Claude; echo x > .Claude/settings.json')
    expect(existsSync(join(root, '.git/hooks/post-commit'))).toBe(false)
    expect(existsSync(join(root, '.git/HEAD'))).toBe(true)
    expect(readFileSync(join(root, '.git/config'), 'utf8')).not.toContain('evil')
    expect(existsSync(join(root, '.Claude'))).toBe(false)
  })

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
