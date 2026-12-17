import { describe, expect, it } from 'vitest'
import { modelIdsOf, modelListUrls } from './endpointModels'

describe('modelListUrls', () => {
  it('asks under the versioned root Codex is given', () => {
    expect(modelListUrls('codex', 'https://gw.example.com/v1/')).toEqual([
      'https://gw.example.com/v1/models',
      'https://gw.example.com/v1/v1/models',
    ])
  })

  it('adds /v1 to the root Claude Code is given, and looks beside /anthropic', () => {
    expect(modelListUrls('claude', 'https://api.deepseek.com/anthropic')).toEqual([
      'https://api.deepseek.com/anthropic/v1/models',
      'https://api.deepseek.com/anthropic/models',
      'https://api.deepseek.com/v1/models',
      'https://api.deepseek.com/models',
    ])
  })

  it('asks nothing of what is not a URL', () => {
    expect(modelListUrls('codex', 'gw.example.com')).toEqual([])
    expect(modelListUrls('claude', '')).toEqual([])
  })
})

describe('modelIdsOf', () => {
  it('reads the ids of an OpenAI or Anthropic list, once each', () => {
    expect(
      modelIdsOf({ object: 'list', data: [{ id: 'a' }, { id: 'b', display_name: 'B' }, { id: 'a' }, {}] }),
    ).toEqual(['a', 'b'])
  })

  it('reads a bare array and Gemini’s names', () => {
    expect(modelIdsOf(['x', 'y'])).toEqual(['x', 'y'])
    expect(modelIdsOf({ models: [{ name: 'models/gemini-pro' }] })).toEqual(['gemini-pro'])
  })

  it('answers null for what is not a list', () => {
    expect(modelIdsOf({ error: { message: 'no' } })).toBeNull()
    expect(modelIdsOf('<html>')).toBeNull()
  })
})
