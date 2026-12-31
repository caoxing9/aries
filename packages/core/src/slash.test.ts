import { describe, expect, it } from 'vitest'
import {
  hidden,
  hint,
  LIMIT_RESET,
  native,
  ORCHESTRATION_SLASH_COMMANDS,
  supportsAriesReview,
  terminalLine,
} from './slash'

describe("Claude Code's interactive commands", () => {
  it("are Aries's to do; the rest go to the agent", () => {
    expect(native('/model')).toEqual({ kind: 'model' })
    expect(native('  /MCP  ')).toEqual({ kind: 'mcp' })
    expect(native('/hooks')).toEqual({ kind: 'terminal', command: 'hooks' })
    expect(native('/limit-reset')).toEqual({ kind: 'terminal', command: LIMIT_RESET })
    expect(native('/clear')).toEqual({ kind: 'clear' })
    expect(native('/allowed-tools')).toEqual({ kind: 'permissions' })
    expect(native('/memory')).toEqual({ kind: 'memory' })
    for (const passes of [
      '/compact',
      '/context',
      '/cost',
      '/review',
      '/init',
      '/my-command',
      '/frontend-design:frontend-design',
    ])
      expect(native(passes)).toBeNull()
    expect(native('/model is what I want to ask about')).toBeNull()
    expect(native('model')).toBeNull()
    expect(native('/')).toBeNull()
  })

  it('leave the list or say where they open', () => {
    expect(hidden('vim') && hidden('terminal-setup') && !hidden('compact')).toBe(true)
    expect(hint('compact')).toBeNull()
    expect(hint('mcp')).toBe('Opens in Aries')
    expect(hint('hooks')).toBe('Opens a terminal running claude')
    expect(terminalLine('mcp')).toBe('claude /mcp\r')
  })

  it('keeps Aries-native commands for Antigravity without hijacking Claude-only terminal commands', () => {
    expect(native('/model', 'antigravity')).toEqual({ kind: 'model' })
    expect(native('/permissions', 'antigravity')).toEqual({ kind: 'permissions' })
    expect(native('/mcp', 'antigravity')).toEqual({ kind: 'mcp' })
    expect(native('/new', 'antigravity')).toEqual({ kind: 'clear' })
    expect(native('/memory', 'antigravity')).toEqual({ kind: 'memory' })
    expect(hint('model', 'antigravity')).toBe('Opens in Aries')
    expect(hint('mcp', 'antigravity')).toBe('Opens in Aries')
    for (const passes of ['/swarm', '/plan', '/boost', '/compact', '/hooks', '/agents', '/plugin']) {
      expect(native(passes, 'antigravity')).toBeNull()
      expect(hint(passes.slice(1), 'antigravity')).toBeNull()
    }
    expect(native('/hooks', 'claude')).toEqual({ kind: 'terminal', command: 'hooks' })
    expect(hint('hooks', 'claude')).toBe('Opens a terminal running claude')
  })

  it('recognizes /btw, /delegate, /handoff, and /review-with across providers while leaving /review alone', () => {
    expect(native('/btw')).toEqual({ kind: 'btw', prompt: undefined })
    expect(native('/btw how does auth work?', 'codex')).toEqual({ kind: 'btw', prompt: 'how does auth work?' })
    expect(native('/delegate')).toEqual({ kind: 'delegate', prompt: undefined })
    expect(native('/delegate write unit tests for auth', 'claude')).toEqual({
      kind: 'delegate',
      prompt: 'write unit tests for auth',
    })
    expect(native('/handoff', 'antigravity')).toEqual({ kind: 'handoff' })
    expect(native('/review-with check error handling', 'claude')).toEqual({
      kind: 'review-with',
      prompt: 'check error handling',
    })
    expect(native('/review', 'claude')).toBeNull()
    expect(native('/review', 'claude', [])).toBeNull()
    expect(native('/review', 'codex')).toBeNull()
    expect(native('/review', 'codex', [])).toBeNull()
    expect(native('/review', 'antigravity')).toBeNull()
    expect(native('/review check edge cases', 'grok')).toBeNull()
    expect(native('/review', 'antigravity', undefined)).toBeNull()
    expect(hint('review', 'antigravity')).toBeNull()
    expect(hint('review', 'grok')).toBeNull()
    expect(supportsAriesReview('antigravity')).toBe(false)
    expect(supportsAriesReview('antigravity', undefined)).toBe(false)
    expect(native('/review', 'antigravity', [])).toEqual({ kind: 'review', prompt: undefined })
    expect(native('/review check edge cases', 'antigravity', [{ name: 'compact' }])).toEqual({
      kind: 'review',
      prompt: 'check edge cases',
    })
    expect(native('/review check edge cases', 'grok', [])).toEqual({
      kind: 'review',
      prompt: 'check edge cases',
    })
    expect(native('/review', 'antigravity', [{ name: 'review' }])).toBeNull()
    expect(native('/review', 'antigravity', ['Review'])).toBeNull()
    expect(supportsAriesReview('claude', [])).toBe(false)
    expect(supportsAriesReview('codex', [])).toBe(false)
    expect(supportsAriesReview('antigravity', [])).toBe(true)
    expect(supportsAriesReview('antigravity', [{ name: 'compact' }])).toBe(true)
    expect(supportsAriesReview('antigravity', [{ name: 'review' }])).toBe(false)
    expect(hint('review', 'claude', [])).toBeNull()
    expect(hint('review', 'codex', [])).toBeNull()
    expect(hint('review', 'antigravity', [])).toBe('Opens in Aries')
    expect(hint('review', 'antigravity', [{ name: 'compact' }])).toBe('Opens in Aries')
    expect(hint('review', 'antigravity', [{ name: 'review' }])).toBeNull()
    expect(ORCHESTRATION_SLASH_COMMANDS.map((c) => c.name)).toEqual(['btw'])
    for (const name of ['handoff', 'delegate', 'review-with']) expect(hidden(name)).toBe(true)
    expect(hidden('btw')).toBe(false)
  })
})
