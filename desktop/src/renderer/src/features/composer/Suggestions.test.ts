// The `/` list finds every command and skill by what is typed, however many there are.
import { describe, expect, it } from 'vitest'
import type { SlashCommand } from '@aries/core/conversation'
import { slashRows } from './Suggestions'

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
    // Opened: its own, under its name, without the name before each.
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
})
