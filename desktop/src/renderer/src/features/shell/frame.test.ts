import { describe, expect, it } from 'vitest'
import { formatPromptLink, fontName, fontSizeOf, looksFixed, MAX_PROMPT_CHARS, parsePromptLink } from './frame'
import { issueBody, issueTitle, issueUrl } from '@aries/core/feedback'

describe('prompt links', () => {
  it('reads the text and the workspace, and nothing else', () => {
    expect(parsePromptLink('aries://prompt?text=Fix%20the%20bug&workspace=w1')).toEqual({
      text: 'Fix the bug',
      workspace: 'w1',
    })
    expect(parsePromptLink('aries://prompt/?text=a+b')).toEqual({ text: 'a b' })
    expect(parsePromptLink('aries://prompts?text=x')).toBeNull()
    expect(parsePromptLink('aries://prompt?text=%20')).toBeNull()
    expect(parsePromptLink('aries://prompt?text=%E4%BD%A0%E5%A5%BD#x')).toEqual({ text: '你好' })
    expect(parsePromptLink('aries://prompt?text=%ZZ')).toBeNull()
    expect(parsePromptLink('aries://prompt?text=a%07b%0Ac')).toEqual({ text: 'ab\nc' })
  })

  it('writes one that reads back the same', () => {
    const text = 'Run `ls -la` & say #1 + 2\nok'
    const link = formatPromptLink(text, 'w 1')!
    expect(parsePromptLink(link)).toEqual({ text, workspace: 'w 1' })
    expect(formatPromptLink('  ')).toBeNull()
    expect(formatPromptLink('x'.repeat(MAX_PROMPT_CHARS + 1))).toBeNull()
  })
})

describe('fonts', () => {
  it('takes the first family of a list, and sizes within what the layout holds', () => {
    expect(fontName('"SF Mono", Menlo')).toBe('SF Mono')
    expect(fontName('  ')).toBe('')
    expect(fontSizeOf(30)).toBe(20)
    expect(fontSizeOf(13.3)).toBe(13.5)
    expect(looksFixed('JetBrains Mono')).toBe(true)
    expect(looksFixed('Helvetica Neue')).toBe(false)
  })
})

describe('reporting an issue', () => {
  it('has its sections, a title from what happened, and the environment', () => {
    const r = {
      title: ' Links do not open ',
      what: 'Pressed a link',
      steps: '1. Open a chat',
      expected: '',
      environment: [['Aries', '0.2.14']] as [string, string][],
    }
    expect(issueTitle('bug', r)).toBe('bug: Links do not open')
    const body = issueBody('bug', r)
    expect(body).toContain('## What happened\n\nPressed a link')
    expect(body).toContain('## Expected\n\n_None given_')
    expect(body).toContain('- Aries: 0.2.14')
    expect(issueUrl('bug', r)).toMatch(
      /^https:\/\/github\.com\/caoxing9\/aries\/issues\/new\?title=bug%3A%20Links%20do%20not%20open&body=.*&labels=bug$/,
    )
    expect(issueTitle('question', { title: '', what: 'It hangs\nmore', steps: '', expected: '' })).toBe(
      'question: It hangs',
    )
  })
})
