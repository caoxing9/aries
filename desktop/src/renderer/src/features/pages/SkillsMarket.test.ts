// The market's list: by vendor, found by what is typed (its name first).
import { describe, expect, it } from 'vitest'
import { installs, type MarketSkill, marketFilter } from './SkillsMarket'

const skill = (name: string, description = '', repo = 'anthropics/skills'): MarketSkill => ({
  name,
  description,
  repo,
  there: false,
})
const collections = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    repos: ['anthropics/skills'],
    skills: [skill('canvas-design', 'Make .pdf art'), skill('pdf')],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    repos: ['openai/plugins'],
    skills: [skill('pdf-tools', '', 'openai/plugins'), skill('slides', '')],
  },
]

describe('marketFilter', () => {
  it('lists one vendor, or all', () => {
    expect(marketFilter(collections, 'openai', '').map((s) => s.name)).toEqual(['pdf-tools', 'slides'])
    expect(marketFilter(collections, 'all', '')).toHaveLength(4)
  })

  it('puts those named so before those that only say it', () => {
    expect(marketFilter(collections, 'all', 'PDF').map((s) => s.name)).toEqual(['pdf', 'pdf-tools', 'canvas-design'])
  })
})

describe('installs', () => {
  it('is short', () => {
    expect(installs(950)).toBe('950')
    expect(installs(14_315)).toBe('14k')
    expect(installs(1_200_000)).toBe('1.2M')
  })
})
