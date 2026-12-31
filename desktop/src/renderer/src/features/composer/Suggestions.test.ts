import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import type { SlashCommand } from '@aries/core/conversation'
import type { Provider } from '@aries/core/model'
import type { ConfiguredAgentRole } from '@aries/core/orchestration'
import { clearAttachments, putAttachments } from '../conversation/store'
import { clearKept, keptCount } from './attach'
import { chipField } from './doc'
import {
  clearSessions,
  existingSession,
  onComposerSelectionChange,
  sameChipData,
  session,
  sessionCount,
  shouldNotifyComposerChange,
  triggerKeyOf,
} from './editor'
import { pickInsertSpec, slashRows } from './Suggestions'

const command = (name: string, skill = false): SlashCommand => ({ name, description: '', hint: '', skill })
const own = ['compact', 'review', 'model', 'permissions', 'new', 'resume', 'status', 'memory'].map((n) => command(n))
const skills = Array.from({ length: 60 }, (_, i) => command(`skill-${String(i).padStart(2, '0')}`, true))

describe('slashRows', () => {
  it('finds a skill past the first fifty, filtered by what is typed before the list is cut', () => {
    const rows = slashRows([...own, ...skills, command('teable:teable-app-builder', true)], 'teable')
    expect(rows.map((r) => r.id)).toEqual(['teable:teable-app-builder'])
    expect(slashRows([...own, ...skills], 'skill-59').map((r) => r.label)).toEqual(['/skill-59'])
  })

  it('lists those that start with what is typed, then those that contain it', () => {
    const rows = slashRows([command('compact'), command('pdf:pdf', true), command('documents:pdf-tools', true)], 'pdf')
    expect(rows.map((r) => r.id)).toEqual(['pdf:pdf', 'documents:pdf-tools'])
  })

  it('hides the commands with no place here and lists a name once', () => {
    const rows = slashRows([command('vim'), command('compact'), command('compact')], '')
    expect(rows.map((r) => r.id)).toEqual(['compact'])
    expect(rows[0].pick).toEqual({ kind: 'slash', insert: '/compact ' })
  })

  it('puts commands, then skills, then plugins, one of many folded into a row when nothing is typed', () => {
    const posthog = (n: string): SlashCommand => ({
      name: `posthog:${n}`,
      description: `(PostHog) About ${n}`,
      hint: '',
      skill: true,
    })
    const many = ['heatmaps', 'flags', 'logs', 'surveys'].map(posthog)
    const small = { name: 'pdf:fill', description: '(PDF) Fill a form', hint: '', skill: true }
    const rows = slashRows([...many, small, command('mine', true), command('compact')], '')
    expect(rows.map((r) => r.label)).toEqual(['/compact', '/mine', 'fill', '/posthog:'])
    expect(rows.map((r) => r.section)).toEqual(['Commands', 'Skills', 'PDF', 'Plugins'])
    expect(rows[3]).toMatchObject({ folder: true, detail: 'PostHog · 4', pick: { kind: 'slash', insert: '/posthog:' } })
    const open = slashRows([posthog('heatmaps'), command('mine', true), posthog('flags')], 'posthog:')
    expect(open.map((r) => [r.prefix, r.label, r.detail, r.section])).toEqual([
      ['/posthog:', 'heatmaps', 'About heatmaps', 'PostHog'],
      ['/posthog:', 'flags', 'About flags', 'PostHog'],
    ])
    expect(open[0].pick).toEqual({ kind: 'slash', insert: '/posthog:heatmaps ' })
  })

  it('keeps argument hints from ACP slash commands', () => {
    const rows = slashRows([{ name: 'plan', description: 'Plan a task', hint: '<goal>', skill: false }], '')
    expect(rows[0].argHint).toBe('<goal>')
  })

  it('suggests /btw without advertising manual delegation, even for provider-supplied commands', () => {
    const commands = ['compact', 'handoff', 'delegate', 'review-with', 'btw', 'review'].map((name) => command(name))
    expect(slashRows(commands, '', 'claude', true).map((row) => row.label)).toEqual(['/btw', '/compact', '/review'])
    expect(slashRows(commands, 'del', 'codex', true)).toEqual([])
    expect(slashRows(commands, 'review', 'codex', true).map((row) => row.label)).toEqual(['/review'])
  })

  it('adds Aries /review only when the provider lacks native /review and shows bound role permissions', () => {
    const writableBtw: ConfiguredAgentRole = {
      id: 'r-btw',
      name: 'fixer',
      provider: 'claude',
      shortcut: 'btw',
      modeId: 'auto',
    }
    const reviewRole: ConfiguredAgentRole = {
      id: 'r-rev',
      name: 'auditor',
      provider: 'codex',
      shortcut: 'review',
      modeId: 'read-only',
    }
    const providers: Provider[] = [
      {
        id: 'claude',
        family: 'claude',
        label: 'Claude',
        status: 'ready',
        enabled: true,
        models: [],
        modes: [{ id: 'auto', label: 'Auto', description: '' }],
        defaultMode: 'auto',
        roles: [writableBtw],
      },
      {
        id: 'codex',
        family: 'codex',
        label: 'Codex',
        status: 'ready',
        enabled: true,
        models: [],
        modes: [{ id: 'read-only', label: 'Read-only', description: '' }],
        defaultMode: 'read-only',
        roles: [reviewRole],
      },
    ]

    expect(slashRows(undefined, '', 'antigravity', true, providers).map((row) => row.label)).toEqual(['/btw'])
    expect(slashRows([], '', 'antigravity', true, providers).map((row) => row.label)).toEqual(['/btw', '/review'])

    const agyRows = slashRows([command('compact')], '', 'antigravity', true, providers)
    expect(agyRows.map((row) => row.label)).toEqual(['/btw', '/review', '/compact'])
    expect(agyRows[0].detail).toContain('@fixer · Claude · Auto')
    expect(agyRows[0].detail).not.toContain('Read-only')
    expect(agyRows[1].detail).toContain('@auditor · Codex · Read-only')

    const agyNativeReview = slashRows([command('compact'), command('review')], '', 'antigravity', true, providers)
    expect(agyNativeReview.map((row) => row.label)).toEqual(['/btw', '/compact', '/review'])
    expect(agyNativeReview[2].section).toBe('Commands')
    expect(agyNativeReview[2].detail).not.toContain('Opens in Aries')

    expect(slashRows([], '', 'claude', true, providers).map((row) => row.label)).toEqual(['/btw'])
    expect(slashRows([command('compact')], '', 'claude', true, providers).map((row) => row.label)).toEqual([
      '/btw',
      '/compact',
    ])
    expect(slashRows([], '', 'codex', true, providers).map((row) => row.label)).toEqual(['/btw'])
    expect(slashRows([command('compact')], '', 'codex', true, providers).map((row) => row.label)).toEqual([
      '/btw',
      '/compact',
    ])
  })

  it('guards role and slash insertions by trigger kind and scrolls the caret into view', () => {
    const state = (doc: string) =>
      EditorState.create({ doc, selection: EditorSelection.cursor(doc.length), extensions: [chipField] })

    const roleSpec = pickInsertSpec(state('ask @rev'), { kind: 'role', insert: '@reviewer ' })
    expect(roleSpec).toMatchObject({
      changes: { from: 4, to: 8, insert: '@reviewer ' },
      scrollIntoView: true,
    })
    expect(state('ask @rev').update(roleSpec).state.doc.toString()).toBe('ask @reviewer ')
    expect(pickInsertSpec(state('/rev'), { kind: 'role', insert: '@reviewer ' })).toEqual({})

    const slashPick = pickInsertSpec(state('/com'), { kind: 'slash', insert: '/compact ' })
    expect(slashPick).toMatchObject({
      changes: { from: 0, to: 4, insert: '/compact ' },
      scrollIntoView: true,
    })
    expect(state('/com').update(slashPick).state.doc.toString()).toBe('/compact ')
    expect(pickInsertSpec(state('@com'), { kind: 'slash', insert: '/compact ' })).toEqual({})
  })
})

describe('composer memory bounds and cursor-move filtering', () => {
  it('scopes kept attachments per composer key and evicts immediately on clearAttachments', () => {
    clearKept('k1')
    clearKept('k2')
    putAttachments('k1', [
      { id: 'img-1', kind: 'image', name: 'a.png', mime: 'image/png', data: 'abc', url: 'data:image/png;base64,abc' },
    ])
    putAttachments('k2', [
      { id: 'img-2', kind: 'image', name: 'b.png', mime: 'image/png', data: 'def', url: 'data:image/png;base64,def' },
    ])
    expect(keptCount('k1')).toBe(1)
    expect(keptCount('k2')).toBe(1)

    clearAttachments('k1')
    expect(keptCount('k1')).toBe(0)
    expect(keptCount('k2')).toBe(1)
    clearAttachments('k2')
    expect(keptCount('k2')).toBe(0)
  })

  it('caps composer editor sessions with LRU at 20 entries', () => {
    clearSessions()
    for (let i = 0; i < 25; i++) session(`s-${i}`, () => `draft ${i}`)
    expect(sessionCount()).toBe(20)
    expect(existingSession('s-0')).toBeUndefined()
    expect(existingSession('s-4')).toBeUndefined()
    expect(existingSession('s-5')).toBeDefined()
    expect(existingSession('s-24')).toBeDefined()

    session('s-5', () => '')
    session('s-25', () => 'newest')
    expect(sessionCount()).toBe(20)
    expect(existingSession('s-5')).toBeDefined()
    expect(existingSession('s-6')).toBeUndefined()
    clearSessions()
  })

  it('suppresses React change notification on pure cursor moves unless a trigger boundary crosses', () => {
    clearSessions()
    const baseState = session('cursor-test', () => 'hello world @src')
    const movedPlain = baseState.update({ selection: EditorSelection.cursor(2) }).state
    const movedPlainAgain = movedPlain.update({ selection: EditorSelection.cursor(5) }).state
    expect(shouldNotifyComposerChange(movedPlain, movedPlainAgain, false, true)).toBe(false)

    const intoTrigger = movedPlainAgain.update({ selection: EditorSelection.cursor(16) }).state
    expect(shouldNotifyComposerChange(movedPlainAgain, intoTrigger, false, true)).toBe(true)

    const withinTrigger = intoTrigger.update({ selection: EditorSelection.cursor(14) }).state
    expect(shouldNotifyComposerChange(intoTrigger, withinTrigger, false, true)).toBe(true)

    const outOfTrigger = withinTrigger.update({ selection: EditorSelection.cursor(3) }).state
    expect(shouldNotifyComposerChange(withinTrigger, outOfTrigger, false, true)).toBe(true)
    expect(shouldNotifyComposerChange(movedPlain, movedPlainAgain, true, false)).toBe(true)
    clearSessions()
  })

  it('distinguishes adjacent identical triggers by start offset in triggerKeyOf', () => {
    clearSessions()
    const baseState = session('dup-trigger', () => '@foo and @foo')
    const first = baseState.update({ selection: EditorSelection.cursor(4) }).state
    const second = baseState.update({ selection: EditorSelection.cursor(13) }).state
    expect(triggerKeyOf(first)).toBe('mention:0:foo')
    expect(triggerKeyOf(second)).toBe('mention:9:foo')
    expect(shouldNotifyComposerChange(first, second, false, true)).toBe(true)

    const off = onComposerSelectionChange('dup-trigger', () => {})
    off()
    clearSessions()
  })

  it('compares ChipData by fields without JSON.stringify', () => {
    expect(
      sameChipData({ kind: 'mention', path: 'a.ts', dir: false }, { kind: 'mention', path: 'a.ts', dir: false }),
    ).toBe(true)
    expect(
      sameChipData({ kind: 'mention', path: 'a.ts', dir: false }, { kind: 'mention', path: 'a.ts', dir: true }),
    ).toBe(false)
    expect(
      sameChipData(
        { kind: 'attachment', id: '1', type: 'image', name: 'a.png', mime: 'image/png' },
        { kind: 'attachment', id: '1', type: 'image', name: 'a.png', mime: 'image/png' },
      ),
    ).toBe(true)
    expect(
      sameChipData(
        { kind: 'attachment', id: '1', type: 'image', name: 'a.png', mime: 'image/png' },
        { kind: 'attachment', id: '2', type: 'image', name: 'a.png', mime: 'image/png' },
      ),
    ).toBe(false)
  })
})
