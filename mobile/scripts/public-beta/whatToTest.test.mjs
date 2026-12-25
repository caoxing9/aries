import { describe, expect, it } from 'vitest'
import { changesFromSubjects, whatToTest } from './whatToTest.mjs'

describe('changesFromSubjects', () => {
  it('keeps features and fixes, without their prefix and pull request', () => {
    expect(
      changesFromSubjects([
        'feat(mobile): Home Screen widgets (#527)',
        'fix: reconnect',
        'feat!: a new app (#1)',
        'chore(release): 0.2.1',
        'docs: a page (#2)',
        '',
      ]),
    ).toEqual(['Home Screen widgets', 'reconnect', 'a new app'])
  })
})

describe('whatToTest', () => {
  it('is in the language of its locale', () => {
    expect(whatToTest('zh-Hans', ['x'])).toContain('这一版的更新：\n· x')
    expect(whatToTest('en-US', ['x'])).toContain('New in this build:\n· x')
  })

  it('has text even without changes', () => {
    expect(whatToTest('zh-Hans', [])).toContain('若干改进和修复')
  })

  it('stays within the length TestFlight takes, focus included', () => {
    const notes = whatToTest('en-US', Array(200).fill('a'.repeat(100)))
    expect(notes.length).toBeLessThanOrEqual(4000)
    expect(notes).toContain('send it as feedback in TestFlight')
  })
})
