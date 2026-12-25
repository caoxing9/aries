import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  findCodexSession,
  findInRecords,
  keep,
  keepFrom,
  of as picturesOf,
  readCodexCwd,
  resetPictureCaches,
} from './pictures'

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

  it('extracts cwd from >8 KB session_meta first lines and filters cross-project Codex sessions', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'aries-pictures-big-meta-'))
    dirs.push(codexHome)
    process.env.CODEX_HOME = codexHome

    const dayDir = join(codexHome, 'sessions', '2026', '01', '02')
    mkdirSync(dayDir, { recursive: true })
    const bigInstructions = 'x'.repeat(28 * 1024)
    const wrongImg = 'data:image/png;base64,WRONG'
    const rightImg = 'data:image/png;base64,RIGHT'

    const wrongPath = join(dayDir, 'rollout-10000000-0000-4000-8000-000000000001.jsonl')
    writeFileSync(
      wrongPath,
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/other-project', base_instructions: bigInstructions } })}\n${JSON.stringify(
        {
          payload: {
            role: 'user',
            id: 'same-msg',
            content: [
              { type: 'input_text', text: 'shared prompt' },
              { type: 'input_image', image_url: wrongImg },
            ],
          },
        },
      )}\n`,
    )

    const rightPath = join(dayDir, 'rollout-10000000-0000-4000-8000-000000000002.jsonl')
    writeFileSync(
      rightPath,
      `${JSON.stringify({ type: 'session_meta', payload: { base_instructions: bigInstructions, cwd: '/tmp/right-project' } })}\n${JSON.stringify(
        {
          payload: {
            role: 'user',
            id: 'same-msg',
            content: [
              { type: 'input_text', text: 'shared prompt' },
              { type: 'input_image', image_url: rightImg },
            ],
          },
        },
      )}\n`,
    )
    const now = new Date('2026-01-02T00:00:00Z')
    utimesSync(wrongPath, new Date(now.getTime() + 5000), new Date(now.getTime() + 5000))
    utimesSync(rightPath, now, now)

    expect(await readCodexCwd(wrongPath, statSync(wrongPath).mtimeMs)).toBe('/tmp/other-project')
    expect(await readCodexCwd(rightPath, statSync(rightPath).mtimeMs)).toBe('/tmp/right-project')
    expect(await findInRecords('/tmp/right-project', 'same-msg', 'shared prompt')).toEqual([rightImg])
  })

  it('force-refreshes cached Codex index on miss within 5s TTL and expires missed cache after 20s or keep()', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'aries-pictures-miss-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'aries-pictures-data-'))
    dirs.push(codexHome, dataDir)
    process.env.CODEX_HOME = codexHome
    const prevData = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dataDir
    try {
      const dayDir = join(codexHome, 'sessions', '2026', '01', '02')
      mkdirSync(dayDir, { recursive: true })
      const firstUuid = '20000000-0000-4000-8000-000000000001'
      const firstPath = join(dayDir, `rollout-${firstUuid}.jsonl`)
      writeFileSync(firstPath, `${JSON.stringify({ payload: { cwd: '/tmp/p' } })}\n`)
      expect(await findCodexSession(firstUuid)).toBe(firstPath)

      const secondUuid = '20000000-0000-4000-8000-000000000002'
      const secondPath = join(dayDir, `rollout-${secondUuid}.jsonl`)
      const img = 'data:image/png;base64,FRESH'
      writeFileSync(
        secondPath,
        `${JSON.stringify({ payload: { cwd: '/tmp/p' } })}\n${JSON.stringify({
          payload: {
            role: 'user',
            id: 'fresh-msg',
            content: [
              { type: 'input_text', text: 'fresh prompt' },
              { type: 'input_image', image_url: img },
            ],
          },
        })}\n`,
      )
      expect(await findCodexSession(secondUuid)).toBe(secondPath)
      expect(await findInRecords('/tmp/p', 'fresh-msg', 'fresh prompt')).toEqual([img])

      expect(await findInRecords('/tmp/p', 'later-msg', 'later prompt')).toEqual([])
      appendFileSync(
        secondPath,
        `${JSON.stringify({
          payload: {
            role: 'user',
            id: 'later-msg',
            content: [
              { type: 'input_text', text: 'later prompt' },
              { type: 'input_image', image_url: 'data:image/png;base64,LATER' },
            ],
          },
        })}\n`,
      )
      expect(await findInRecords('/tmp/p', 'later-msg', 'later prompt')).toEqual([])
      vi.advanceTimersByTime(21_000)
      expect(await findInRecords('/tmp/p', 'later-msg', 'later prompt')).toEqual(['data:image/png;base64,LATER'])

      expect(await findInRecords('/tmp/p', 'kept-msg', 'kept prompt')).toEqual([])
      appendFileSync(
        secondPath,
        `${JSON.stringify({
          payload: {
            role: 'user',
            id: 'kept-msg',
            content: [
              { type: 'input_text', text: 'kept prompt' },
              { type: 'input_image', image_url: 'data:image/png;base64,KEPT' },
            ],
          },
        })}\n`,
      )
      await keep('kept-msg', 'kept prompt', ['data:image/png;base64,KEPT'])
      expect(await findInRecords('/tmp/p', 'kept-msg', 'kept prompt')).toEqual(['data:image/png;base64,KEPT'])
    } finally {
      if (prevData === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prevData
    }
  })

  it('awaits in-flight keep writes inside of() and writes data before pointer atomically', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aries-pictures-race-'))
    dirs.push(dataDir)
    const prevData = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dataDir
    try {
      const pic = ['data:image/png;base64,RACEOK']
      const writePromise = keep('race-msg-1', 'race prompt', pic)
      const [byId, byText] = await Promise.all([picturesOf('race-msg-1', ''), picturesOf('', 'race prompt')])
      await writePromise
      expect(byId).toEqual(pic)
      expect(byText).toEqual(pic)

      keepFrom({
        message: {
          messageId: 'race-msg-2',
          text: 'from frame',
          images: [{ mimeType: 'image/png', data: 'FRAMEOK' }],
        },
      })
      expect(await picturesOf('race-msg-2', 'from frame')).toEqual(['data:image/png;base64,FRAMEOK'])
    } finally {
      if (prevData === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prevData
    }
  })
})
