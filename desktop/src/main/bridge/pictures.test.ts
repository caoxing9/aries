import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findCodexSession, findInRecords, resetPictureCaches } from './pictures'

describe('codex session directory cache refresh', () => {
  const dirs: string[] = []
  const prevCodex = process.env.CODEX_HOME

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'))
    resetPictureCaches()
  })

  afterEach(() => {
    vi.useRealTimers()
    resetPictureCaches()
    if (prevCodex === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodex
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('re-stats cached .jsonl files on TTL refresh even when parent dir mtimeMs is unchanged', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'aries-pictures-codex-'))
    dirs.push(codexHome)
    process.env.CODEX_HOME = codexHome

    const dayDir = join(codexHome, 'sessions', '2026', '01', '01')
    mkdirSync(dayDir, { recursive: true })
    const cwd = '/tmp/project-a'
    const header = `${JSON.stringify({ payload: { cwd } })}\n`

    const resumedUuid = '00000000-0000-4000-8000-000000000001'
    const resumedPath = join(dayDir, `rollout-${resumedUuid}.jsonl`)
    writeFileSync(resumedPath, header)
    const oldestTime = new Date('2026-01-01T00:00:00Z')
    utimesSync(resumedPath, oldestTime, oldestTime)

    for (let i = 0; i < 305; i++) {
      const otherPath = join(dayDir, `rollout-00000000-0000-4000-8000-${String(i + 2).padStart(12, '0')}.jsonl`)
      writeFileSync(otherPath, header)
      const t = new Date(oldestTime.getTime() + (i + 1) * 1000)
      utimesSync(otherPath, t, t)
    }

    const dirMtime = statSync(dayDir).mtime
    expect(await findCodexSession(resumedUuid)).toBe(resumedPath)

    const img = 'data:image/png;base64,iVBORw0KGgo='
    const line = `${JSON.stringify({
      payload: {
        role: 'user',
        id: 'resumed-msg-1',
        content: [
          { type: 'input_text', text: 'check screenshot' },
          { type: 'input_image', image_url: img },
        ],
      },
    })}\n`
    appendFileSync(resumedPath, line)
    const newestTime = new Date('2026-01-02T00:00:00Z')
    utimesSync(resumedPath, newestTime, newestTime)
    utimesSync(dayDir, dirMtime, dirMtime)

    vi.advanceTimersByTime(6000)

    const found = await findInRecords(cwd, 'resumed-msg-1', 'check screenshot')
    expect(found).toEqual([img])
  })
})
