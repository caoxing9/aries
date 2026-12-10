// Property-based test suite for Aries Desktop bug-fix history (P43–P64 + S15).
// Deterministic Mulberry32 PRNG, zero external dependencies.

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history, invertedEffects, redo, undo } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/Applications/Aries.app/Contents/MacOS/Aries' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {} },
  net: {},
  powerMonitor: { isOnBatteryPower: () => false, on: () => {} },
  shell: { openPath: async () => '' },
}))

import { type LidMode, lidWanted, sudoersRule } from './main/lid'
import { parseFeed, zipFor } from './main/newId'
import { changesOf, compareVersions } from './main/releaseNotes'
import { installOf } from './main/settings'
import { failWhenStalled, type StallableRequest } from './main/stall'
import { readLines } from './main/usageScan'
import {
  addChips,
  type ChipData,
  chipField,
  chipsOf,
  createState,
  deletedChips,
  insertChipsSpec,
  insertMentionSpec,
  slashSpec,
  triggerOf,
} from './renderer/src/features/composer/doc'
import { limitWindow, type ProviderUsage } from './renderer/src/features/pages/records'
import { shownHere, textKind } from './renderer/src/features/timeline/shown'
import { mcpServers, serverLabel } from './shared/mcp'

function makeRng(seed: number) {
  let s = seed >>> 0
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(p = 0.5): boolean {
      return next() < p
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)]
    },
    str(alphabet: string, minLen: number, maxLen: number): string {
      const len = minLen + Math.floor(next() * (maxLen - minLen + 1))
      let out = ''
      for (let i = 0; i < len; i++) out += alphabet[Math.floor(next() * alphabet.length)]
      return out
    },
  }
}

describe('PBT history: desktop composer, main & shared (P43–P64 + S15)', () => {
  it('P43: triggerOf slash rules allow start/space/CJK and reject ASCII file paths', () => {
    const rng = makeRng(4300)
    const cjkChars = ['帮', '看', '写', '，', '。', '：']
    for (let i = 0; i < 200; i++) {
      const q = rng.str('abcdefghijklmnopqrstuvwxyz0123456789-_', 0, 12)
      // At start of message
      expect(triggerOf(`/${q}`)).toEqual({ kind: 'slash', query: q, start: true })
      // After space
      const prefix = rng.str('abc 123', 1, 10)
      expect(triggerOf(`${prefix} /${q}`)).toEqual({ kind: 'slash', query: q })
      // Straight after CJK character
      const cjk = rng.pick(cjkChars)
      expect(triggerOf(`${cjk}/${q}`)).toEqual({ kind: 'slash', query: q })
      // ASCII word before slash (file path) MUST return null
      const ascii = rng.str('abcdefghijklmnopqrstuvwxyz0123456789', 1, 8)
      expect(triggerOf(`${ascii}/${q}`)).toBeNull()
      // slashSpec preserves text strictly before '/'
      const before = `${prefix} /${q}`
      const spec = slashSpec(before.length, q, '/skill ')
      const st = EditorState.create({ doc: before }).update(spec).state
      expect(st.doc.toString()).toBe(`${prefix} /skill `)
    }
  })

  it('P44: CodeMirror chipField stays strictly sorted and non-overlapping under random edits + undo/redo', () => {
    const rng = makeRng(4400)
    const ext = [history(), invertedEffects.of(deletedChips)]
    for (let trial = 0; trial < 40; trial++) {
      let state = createState(`pbt-${trial}`, 'hello world', ext)
      let chipSeq = 0
      const assertInvariants = (s: EditorState) => {
        const chips = chipsOf(s)
        for (let i = 0; i < chips.length; i++) {
          expect(chips[i].to).toBeGreaterThan(chips[i].from)
          expect(chips[i].to).toBeLessThanOrEqual(s.doc.length)
          if (i > 0) {
            expect(chips[i - 1].to).toBeLessThanOrEqual(chips[i].from)
          }
        }
      }
      for (let step = 0; step < 30; step++) {
        const op = rng.int(0, 5)
        const len = state.doc.length
        if (op === 0) {
          // Insert text at random position (including right at chip boundaries!)
          const chips = chipsOf(state)
          const pos = chips.length && rng.bool(0.6) ? rng.pick([chips[0].from, chips[0].to]) : rng.int(0, len)
          const txt = rng.str('abc ', 1, 5)
          const tr = state.update({ changes: { from: pos, to: pos, insert: txt } })
          // Typing at exact edge of a chip must NEVER mark that chip deleted
          if (chips.length && (pos === chips[0].from || pos === chips[0].to)) {
            const gone = deletedChips(tr)
            const affected = gone.flatMap((e) => e.value).some((g) => g.from === chips[0].from && g.to === chips[0].to)
            expect(affected).toBe(false)
          }
          state = tr.state
        } else if (op === 1 && len > 0) {
          // Delete random range
          const a = rng.int(0, len - 1)
          const b = rng.int(a + 1, Math.min(len, a + 4))
          state = state.update({ changes: { from: a, to: b } }).state
        } else if (op === 2) {
          // Insert attachment chip
          const at = rng.int(0, len)
          const data: Extract<ChipData, { kind: 'attachment' }> = {
            kind: 'attachment',
            id: `att-${chipSeq++}`,
            type: 'image',
            name: 'pic.png',
            mime: 'image/png',
          }
          state = state.update(insertChipsSpec(state, [data], at)).state
        } else if (op === 3) {
          // Insert mention chip
          const at = rng.int(0, len)
          state = state.update(insertMentionSpec(at, at, `src/f${chipSeq++}.ts`, false)).state
        } else if (op === 4) {
          // Duplicate addChips at existing chip range must be deduplicated cleanly
          const chips = chipsOf(state)
          if (chips.length > 0) {
            state = state.update({ effects: addChips.of([chips[0], chips[0]]) }).state
          }
        } else {
          // Undo or redo via minimal command dispatch
          const cmd = rng.bool() ? undo : redo
          cmd({
            state,
            dispatch: (tr) => {
              state = tr.state
            },
          })
        }
        assertInvariants(state)
      }
      expect(state.field(chipField)).toBeDefined()
    }
  })

  it('P46: limitWindow resets pct to 0 whenever resetsAt <= now and keeps used when resetsAt > now', () => {
    const rng = makeRng(4600)
    const now = Date.UTC(2026, 5, 1, 12, 0, 0)
    for (let i = 0; i < 200; i++) {
      const used = rng.int(1, 100)
      const deltaMs = rng.int(-3_600_000, 3_600_000)
      const resetsAt = new Date(now + deltaMs).toISOString()
      const usage: ProviderUsage = {
        id: 'claude',
        name: 'Claude',
        windows: [{ id: 'five_hour', label: '5h session', used, resetsAt }],
      }
      const res = limitWindow(usage, 5 * 3600, now)
      expect(res).not.toBeNull()
      if (deltaMs <= 0) {
        expect(res).toEqual({ pct: 0 })
      } else {
        expect(res).toEqual({ pct: used, resets: now + deltaMs })
      }
    }
  })

  it('P47: installOf classifies native, brew-cask, brew-formula, npm and rejects bad brew tokens', () => {
    const rng = makeRng(4700)
    for (let i = 0; i < 100; i++) {
      const tok = `tool-${rng.str('abc0123._+-', 1, 10)}`
      expect(installOf(`/opt/homebrew/Caskroom/${tok}/1.0/bin/x`)).toEqual({ kind: 'brew-cask', name: tok })
      expect(installOf(`/opt/homebrew/Cellar/${tok}/1.0/bin/x`)).toEqual({ kind: 'brew-formula', name: tok })
      expect(installOf(`/usr/local/lib/node_modules/@scope/${tok}/bin.js`)).toEqual({
        kind: 'npm',
        name: `@scope/${tok}`,
      })
      // Token with shell metacharacters / spaces rejected
      expect(installOf(`/opt/homebrew/Caskroom/${tok};rm/1.0/bin/x`)).toBeNull()
    }
    expect(installOf('/Users/me/.local/share/claude/versions/2.0.0')).toEqual({ kind: 'claude-native' })
    expect(installOf('/Users/me/.local/bin/agy')).toEqual({ kind: 'agy-native' })
  })

  it('P49: failWhenStalled timer state machine never cancels on finish/close and fires once on stall', () => {
    vi.useFakeTimers()
    try {
      const rng = makeRng(4900)
      for (let trial = 0; trial < 80; trial++) {
        let aborts = 0
        let fails = 0
        const req = Object.assign(new EventEmitter(), {
          abort() {
            aborts++
          },
        }) as StallableRequest
        const timeout = 1000
        failWhenStalled(req, () => fails++, timeout)

        // Request finish/close MUST NOT disarm timeout
        req.emit('finish')
        req.emit('close')

        const shouldStall = rng.bool()
        if (shouldStall) {
          if (rng.bool()) {
            const resp = new EventEmitter()
            req.emit('response', resp)
            vi.advanceTimersByTime(500)
            resp.emit('data', Buffer.from('x'))
            vi.advanceTimersByTime(500)
            expect(aborts).toBe(0)
            expect(fails).toBe(0)
            vi.advanceTimersByTime(500)
          } else {
            vi.advanceTimersByTime(1000)
          }
          expect(aborts).toBe(1)
          expect(fails).toBe(1)
        } else {
          const resp = new EventEmitter()
          req.emit('response', resp)
          const chunks = rng.int(1, 6)
          for (let c = 0; c < chunks; c++) {
            vi.advanceTimersByTime(rng.int(100, 900))
            resp.emit('data', Buffer.from('ok'))
          }
          resp.emit('end')
          vi.advanceTimersByTime(5000)
          expect(aborts).toBe(0)
          expect(fails).toBe(0)
        }
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('P50: compareVersions is a total preorder and changesOf strips boilerplate cleanly', () => {
    const rng = makeRng(5000)
    const genVer = () => `${rng.int(0, 3)}.${rng.int(0, 20)}.${rng.int(0, 250)}`
    for (let i = 0; i < 150; i++) {
      const a = genVer()
      const b = genVer()
      const c = genVer()
      expect(compareVersions(a, a)).toBe(0)
      expect(Math.sign(compareVersions(a, b))).toBe(-Math.sign(compareVersions(b, a)))
      if (compareVersions(a, b) <= 0 && compareVersions(b, c) <= 0) {
        expect(compareVersions(a, c)).toBeLessThanOrEqual(0)
      }
    }
    const notes = [
      "## What's Changed",
      '* chore(release): bump 0.2.100 by @bot in https://github.com/o/r/pull/1',
      '* @newbie made their first contribution in https://github.com/o/r/pull/2',
      '* fix(core): keep diffs accurate by @alice in https://github.com/o/r/pull/42',
      '- feat(ui): crisp icons (#43)',
      '**Full Changelog**: https://github.com/o/r/compare/v1...v2',
    ].join('\n')
    expect(changesOf(notes)).toEqual([
      { title: 'fix(core): keep diffs accurate', pr: 42 },
      { title: 'feat(ui): crisp icons', pr: 43 },
    ])
  })

  it('P51: parseFeed & zipFor round-trip generated feeds and ignore non-zip/releaseNotes items', () => {
    const rng = makeRng(5100)
    for (let i = 0; i < 80; i++) {
      const ver = `0.${rng.int(1, 9)}.${rng.int(1, 300)}`
      const shaArm = rng.str('ABCDEF0123456789', 16, 24)
      const shaX64 = rng.str('ABCDEF0123456789', 16, 24)
      const yml = [
        `version: ${ver}`,
        'files:',
        `  - url: Aries-${ver}-mac-arm64.zip`,
        `    sha512: ${shaArm}`,
        `  - url: Aries-${ver}-mac-x64.zip`,
        `    sha512: ${shaX64}`,
        `  - url: Aries-${ver}-mac-arm64.dmg`,
        `    sha512: DMGIGNORE`,
        'releaseNotes: |',
        '  - url: fake-mac-arm64.zip',
        '    sha512: FAKE',
      ].join('\n')
      const feed = parseFeed(yml)
      expect(feed?.version).toBe(ver)
      expect(feed?.files).toHaveLength(2)
      expect(zipFor(feed!.files, 'arm64')).toEqual({ url: `Aries-${ver}-mac-arm64.zip`, sha512: shaArm })
      expect(zipFor(feed!.files, 'x64')).toEqual({ url: `Aries-${ver}-mac-x64.zip`, sha512: shaX64 })
    }
  })

  it('P54: mcpServers is total on arbitrary inputs and serverLabel extracts plugin name', () => {
    const rng = makeRng(5400)
    const junk: unknown[] = [
      null,
      undefined,
      0,
      'str',
      {},
      { mcpServers: 'bad' },
      { mcpServers: [null, {}, { name: '' }] },
    ]
    for (const j of junk) {
      const res = mcpServers(j)
      if (res !== null) expect(res).toEqual([])
    }
    for (let i = 0; i < 100; i++) {
      const plugin = rng.str('abcdef', 2, 10)
      const srv = rng.str('xyz123', 2, 10)
      expect(serverLabel(`plugin:${plugin}:${srv}`)).toBe(plugin)
      expect(serverLabel(srv)).toBe(srv)
    }
  })

  it('P55: shownHere & textKind are case-insensitive and reject non-previewable binary/office archives', () => {
    const previewable = ['png', 'PNG', 'JpG', 'pdf', 'PDF', 'md', 'MDX', 'ts', 'RS', 'json', 'html', 'HTM']
    const nonPreview = ['docx', 'DOCX', 'xlsx', 'pptx', 'zip', 'dmg', 'exe', 'bin', 'tar']
    const mk = (name: string, kind: 'file' | 'image' | 'page' | 'video' = 'file') => ({
      path: `/tmp/${name}`,
      name,
      extension: name.includes('.') ? `.${name.split('.').pop()}` : '',
      kind,
      size: 100,
    })
    for (const ext of previewable) {
      expect(shownHere(mk(`file.${ext}`))).toBe(true)
    }
    expect(shownHere(mk('clip.mp4', 'video'))).toBe(true)
    expect(shownHere(mk('shot.raw', 'image'))).toBe(true)
    expect(shownHere(mk('index', 'page'))).toBe(true)
    for (const ext of nonPreview) {
      expect(shownHere(mk(`file.${ext}`))).toBe(false)
      expect(textKind(mk(`file.${ext}`))).toBeNull()
    }
  })

  it('P63: lidWanted exhaustive truth table & sudoersRule injection rejection', () => {
    const modes: LidMode[] = ['off', 'power', 'always']
    for (const mode of modes) {
      for (const busy of [false, true]) {
        for (const onBattery of [false, true]) {
          const expected = busy && mode !== 'off' && (mode === 'always' || !onBattery)
          expect(lidWanted(mode, busy, onBattery)).toBe(expected)
        }
      }
    }
    for (const bad of ['root ALL=(ALL)', 'a\nb', 'user;id', '', '../etc']) {
      expect(() => sudoersRule(bad)).toThrow()
    }
  })

  it('S15: usageScan readLines is invariant to chunk sizes across random multi-byte UTF-8 boundaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aries-pbt-lines-'))
    try {
      const rng = makeRng(1500)
      const expected = Array.from({ length: 40 }, (_, i) => `{"i":${i},"txt":"hello-中文-🚀-${rng.str('abc', 1, 20)}"}`)
      const content = `${expected.join('\n')}\n`
      const file = join(dir, 'session.jsonl')
      writeFileSync(file, content, 'utf8')
      const totalBytes = Buffer.byteLength(content, 'utf8')

      for (const chunk of [3, 7, 17, 64, 256, 4096]) {
        const got: string[] = []
        const consumed = await readLines(file, 0, totalBytes, (l) => got.push(l), chunk)
        expect(consumed).toBe(totalBytes)
        expect(got).toEqual(expected)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
