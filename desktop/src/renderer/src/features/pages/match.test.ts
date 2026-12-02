import { describe, expect, it } from 'vitest'
import { rank, score } from './match'

describe('match', () => {
  it('finds every word somewhere', () => {
    expect(score('fix', ['Fix the login bug', 'aries'])).toBeGreaterThan(0)
    expect(score('login aries', ['Fix the login bug', 'aries'])).toBeGreaterThan(0)
    expect(score('login teable', ['Fix the login bug', 'aries'])).toBe(0)
    expect(score('', ['anything'])).toBe(1)
  })

  it('ranks a name before a project, a start before a middle', () => {
    const items = [
      { name: 'Refactor', project: 'api' },
      { name: 'API keys', project: 'web' },
      { name: 'Rapid build', project: 'web' },
    ]
    expect(rank(items, 'api', (i) => [i.name, i.project]).map((i) => i.name)).toEqual([
      'API keys',
      'Refactor',
      'Rapid build',
    ])
  })

  it('takes the letters in order for a sloppy query', () => {
    expect(score('nwspc', ['New workspace'])).toBeGreaterThan(0)
    expect(score('x', ['New workspace'])).toBe(0)
  })

  it('leaves the order alone for an empty query', () => {
    const items = ['b', 'a']
    expect(rank(items, ' ', (i) => [i])).toEqual(['b', 'a'])
  })
})
