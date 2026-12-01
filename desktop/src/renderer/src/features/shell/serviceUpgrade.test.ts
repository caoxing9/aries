import { describe, expect, it } from 'vitest'
import type { Agent } from '@sophon/core/model'
import { newerVersion, upgradeDue } from './serviceUpgrade'

const agent = (patch: Partial<Agent>): Agent =>
  ({ status: 'idle', updatedAt: '2026-01-01T00:00:00Z', lastUserMessageAt: '', ...patch }) as Agent

describe('newerVersion', () => {
  it('compares number by number', () => {
    expect(newerVersion('0.2.106', '0.2.105')).toBe(true)
    expect(newerVersion('0.10.0', '0.9.9')).toBe(true)
    expect(newerVersion('0.2.105', '0.2.105')).toBe(false)
    expect(newerVersion('0.2.104', '0.2.105')).toBe(false)
    expect(newerVersion('v1.0.0-beta', '0.9.0')).toBe(true)
  })
})

describe('upgradeDue', () => {
  const now = Date.parse('2026-01-01T01:00:00Z')
  it('replaces an older service when all is still', () => {
    expect(upgradeDue('0.2.104', '0.2.105', [agent({})], now)).toBe(true)
  })
  it('waits while an agent runs or has just changed', () => {
    expect(upgradeDue('0.2.104', '0.2.105', [agent({ status: 'running' })], now)).toBe(false)
    expect(upgradeDue('0.2.104', '0.2.105', [agent({ updatedAt: '2026-01-01T00:59:50Z' })], now)).toBe(false)
  })
  it('leaves a service as new as the carried one', () => {
    expect(upgradeDue('0.2.105', '0.2.105', [], now)).toBe(false)
    expect(upgradeDue('0.2.106', '0.2.105', [], now)).toBe(false)
    expect(upgradeDue('0.2.104', null, [], now)).toBe(false)
  })
})
