import { beforeEach, describe, expect, it, vi } from 'vitest'

const ran: string[][] = []

vi.mock('electron', () => ({ ipcMain: { handle: () => {} } }))
vi.mock('node:fs', () => ({ existsSync: () => true }))
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) => {
    if (file.endsWith('gh')) ran.push(args)
    done(null, file.endsWith('gh') ? '[]' : 'git@github.com:caoxing9/aries.git\n', '')
  },
}))

const { runGithub } = await import('./github')

const list = async (state: string, mine?: boolean) => {
  const answer = await runGithub({ op: 'repo', root: '/Users/me/aries', state, limit: 80, mine })
  return { answer, args: ran[0].join(' ') }
}

describe("a project's pull requests", () => {
  beforeEach(() => {
    ran.length = 0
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
