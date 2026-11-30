import { describe, expect, it } from 'vitest'
import { setLang } from '@/i18n'
import { agoLong, importGroups } from './dialogLib'
import { issueBody, issueFrame, issueTitle, issueUrl } from './feedback'

describe('reporting an issue, as the NSH app files it', () => {
  it('gives the relay the same issue and a label it knows', () => {
    const r = { title: 'Links', what: 'Pressed one', steps: '', expected: '' }
    const f = issueFrame('feature', r)
    expect(f.type).toBe('report')
    expect(f.title).toBe('feat: Links')
    expect(f.label).toBe('enhancement')
    expect(f.body).toBe(issueBody('feature', r))
  })

  it('has a bug’s sections and environment', () => {
    const r = { title: ' Links do not open ', what: 'Pressed a link', steps: '1. Open a chat', expected: '', environment: [['Sophon', '0.2.14']] as [string, string][] }
    expect(issueTitle('bug', r)).toBe('bug: Links do not open')
    const b = issueBody('bug', r)
    expect(b).toContain('## What happened\n\nPressed a link')
    expect(b).toContain('## Expected\n\n_None given_')
    expect(b).toContain('- Sophon: 0.2.14')
    expect(b.endsWith('_Reported from Sophon_\n')).toBe(true)
  })

  it('names the issue by its first line when it has no title, and opens GitHub with it', () => {
    expect(issueTitle('question', { title: '', what: 'Why?\nmore', steps: '', expected: '' })).toBe('question: Why?')
    expect(issueUrl('bug', { title: 'a b', what: '', steps: '', expected: '' })).toMatch(/^https:\/\/github\.com\/caoxing9\/sophon\/issues\/new\?title=bug%3A%20a%20b&body=.*&labels=bug$/)
  })
})

describe('the dialogs', () => {
  it('group projects to import by repository, the others apart', () => {
    const p = (path: string, git: boolean, remoteKey?: string, repository?: string) => ({ path, title: path, git, remoteKey, repository, lastActivity: '', sources: [], sessions: [] })
    const { groups, other } = importGroups([p('/a', true, 'gh/x', 'x'), p('/b', false), p('/c', true, 'gh/x', 'x'), p('/d', true)])
    expect(groups.map(([l, m]) => [l, m.map((x) => x.path)])).toEqual([
      ['x', ['/a', '/c']],
      ['/d', ['/d']],
    ])
    expect(other.map((x) => x.path)).toEqual(['/b'])
  })

  it('write a time long, in English and Chinese', () => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    setLang('en')
    expect(agoLong('2026-12-01T11:59:30Z', now)).toBe('just now')
    expect(agoLong('2026-12-01T11:00:00Z', now)).toBe('1 hour ago')
    expect(agoLong('2026-11-28T12:00:00Z', now)).toBe('3 days ago')
    setLang('zh')
    expect(agoLong('2026-12-01T09:00:00Z', now)).toBe('3 小时前')
    setLang('en')
  })
})
