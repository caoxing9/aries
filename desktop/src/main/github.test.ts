import { beforeEach, describe, expect, it, vi } from 'vitest'

const ran: string[][] = []
let reply: (args: string[]) => string = () => '[]'
let ghInstalled = true
let ghErrno: string | undefined

vi.mock('electron', () => ({ ipcMain: { handle: () => {} } }))
vi.mock('node:fs', () => ({ existsSync: () => ghInstalled }))
vi.mock('node:child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    _options: unknown,
    done: (e: (Error & { code?: string }) | null, out: string, err: string) => void,
  ) => {
    if (file.endsWith('gh')) {
      ran.push(args)
      if (ghErrno) {
        const err = Object.assign(new Error('spawn ENOENT'), { code: ghErrno })
        ghErrno = undefined
        done(err, '', '')
        return
      }
    }
    done(null, file.endsWith('gh') ? reply(args) : 'git@github.com:caoxing9/aries.git\n', '')
  },
}))

const { runGithub, SETTLE_WAITS, shows } = await import('./github')

const list = async (state: string, mine?: boolean) => {
  const answer = await runGithub({ op: 'repo', root: '/Users/me/aries', state, limit: 80, mine })
  return { answer, args: ran[0].join(' ') }
}

describe("a project's pull requests", () => {
  beforeEach(() => {
    ran.length = 0
    ghInstalled = true
    ghErrno = undefined
  })

  it("are everyone's unless the user's alone are asked for", async () => {
    const { answer, args } = await list('open')
    expect(args).toContain('pr list --repo caoxing9/aries --state open')
    expect(args).not.toContain('--author')
    expect(answer).not.toHaveProperty('mine')
  })

  it("are GitHub's answer for the user, which says so", async () => {
    const { answer, args } = await list('merged', true)
    expect(args).toContain('--author @me')
    expect(answer.mine).toBe(true)
  })

  it('leave the merged ones out of the closed', async () => {
    expect((await list('closed')).args).toContain('--state closed --search -is:merged')
    ran.length = 0
    expect((await list('all')).args).not.toContain('--search')
  })
})

describe('an action on a pull request', () => {
  beforeEach(() => {
    ran.length = 0
    reply = () => '[]'
    vi.useFakeTimers()
  })

  it('shows done only as GitHub says so', () => {
    expect(shows('squash', { state: 'OPEN' })).toBe(false)
    expect(shows('squash', { state: 'MERGED' })).toBe(true)
    expect(shows('close', { state: 'CLOSED' })).toBe(true)
    expect(shows('reopen', { state: 'CLOSED' })).toBe(false)
    expect(shows('draft', { draft: false })).toBe(false)
    expect(shows('ready', { draft: false })).toBe(true)
  })

  it('reads again while a merge just done still reads open', async () => {
    let reads = 0
    reply = (args) => {
      if (args[1] !== 'view') return ''
      reads += 1
      return JSON.stringify({ number: 349, state: reads < 3 ? 'OPEN' : 'MERGED' })
    }
    const answer = runGithub({ op: 'act', repo: 'caoxing9/aries', number: 349, action: 'squash' })
    await vi.runAllTimersAsync()
    expect((await answer).state).toBe('MERGED')
    expect(reads).toBe(3)
    expect(ran[0].join(' ')).toBe('pr merge 349 --repo caoxing9/aries --squash')
    vi.useRealTimers()
  })

  it('gives up after a few reads, with what GitHub last said', async () => {
    let reads = 0
    reply = (args) => {
      if (args[1] !== 'view') return ''
      reads += 1
      return JSON.stringify({ number: 349, state: 'OPEN' })
    }
    const answer = runGithub({ op: 'act', repo: 'caoxing9/aries', number: 349, action: 'merge' })
    await vi.runAllTimersAsync()
    expect((await answer).state).toBe('OPEN')
    expect(reads).toBe(SETTLE_WAITS.length + 1)
    vi.useRealTimers()
  })

  it('does not cache missing gh lookups and recovers immediately after ENOENT and reinstall', async () => {
    vi.useRealTimers()
    ghInstalled = true
    ghErrno = 'ENOENT'
    await expect(runGithub({ op: 'repo', root: '/Users/me/aries', state: 'open', limit: 10 })).rejects.toThrow()

    ghInstalled = false
    await expect(runGithub({ op: 'repo', root: '/Users/me/aries', state: 'open', limit: 10 })).rejects.toThrow(
      /not installed/i,
    )

    ghInstalled = true
    const answer = await runGithub({ op: 'repo', root: '/Users/me/aries', state: 'open', limit: 10 })
    expect(answer.items).toEqual([])
  })
})
