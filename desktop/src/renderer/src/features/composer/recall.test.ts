import { EditorState, type TransactionSpec } from '@codemirror/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '@aries/core/timeline'
import { chipField, chipsOf, insertChipsSpec, insertMentionSpec, outgoing } from './doc'
import { type Logged, recallField, recalling, recallSpec, sentFrom, sentTexts, toLog, wordsOf } from './recall'

const state = (text = '', caret = text.length) =>
  EditorState.create({ doc: text, selection: { anchor: caret }, extensions: [chipField, recallField] })
const apply = (s: EditorState, spec: TransactionSpec) => s.update(spec).state
const SENT = ['first', 'second', 'third']
const press = (s: EditorState, key: 'up' | 'down', sent = SENT) => {
  const spec = recallSpec(s, key === 'up', () => [...sent])
  return spec ? apply(s, spec) : null
}
const text = (s: EditorState | null) => s?.doc.toString()

describe('↑ and ↓ in the composer', () => {
  it('go back through what was sent, and forward to the empty composer', () => {
    let s = press(state(), 'up')!
    expect(text(s)).toBe('third')
    expect(s.selection.main.head).toBe(5)
    expect(recalling(s)).toBe(true)
    s = press(press(s, 'up')!, 'up')!
    expect(text(s)).toBe('first')
    expect(press(s, 'up')).toBeNull()
    s = press(press(s, 'down')!, 'down')!
    expect(text(s)).toBe('third')
    s = press(s, 'down')!
    expect(text(s)).toBe('')
    expect(recalling(s)).toBe(false)
    expect(press(s, 'down')).toBeNull()
  })

  it('bring the draft back with its mentions', () => {
    let s = apply(state('See '), insertMentionSpec(4, 4, 'src/main.rs', false))
    // Only from the start of the text: elsewhere it is a line up.
    expect(press(s, 'up')).toBeNull()
    s = apply(s, { selection: { anchor: 0 } })
    s = press(s, 'up')!
    expect(chipsOf(s)).toEqual([])
    s = press(s, 'down')!
    expect(text(s)).toBe('See @src/main.rs ')
    expect(chipsOf(s).map((c) => c.data)).toEqual([{ kind: 'mention', path: 'src/main.rs', dir: false }])
  })

  it('leave the caret its lines once it was moved, and an edited message is a draft', () => {
    const sent = ['older', 'one\ntwo']
    let s = press(state(), 'up', sent)!
    const inside = apply(s, { selection: { anchor: 5 } })
    expect(press(inside, 'up', sent)).toBeNull()
    expect(press(inside, 'down', sent)).toBeNull()
    expect(text(press(apply(s, { selection: { anchor: 0 } }), 'up', sent))).toBe('older')
    s = apply(s, { changes: { from: 7, insert: '!' }, selection: { anchor: 8 } })
    expect(recalling(s)).toBe(false)
    expect(press(s, 'up', sent)).toBeNull()
  })

  it('leave a composer with a picture, or with nothing sent before, as it is', () => {
    const picture = { kind: 'attachment' as const, id: 'i', type: 'image' as const, name: 'a.png', mime: 'image/png' }
    const s = apply(state(), insertChipsSpec(state(), [picture]))
    expect(press(apply(s, { selection: { anchor: 0 } }), 'up')).toBeNull()
    expect(press(state(), 'up', [])).toBeNull()
    expect(press(state('only', 0), 'up', ['only'])).toBeNull()
  })

  it('make a mention of a conversation or a model a chip again', () => {
    const s = press(state(), 'up', ['@model:codex look at @conversation:a1'])!
    expect(chipsOf(s).map((c) => c.data.kind === 'mention' && c.data.path)).toEqual(['model:codex', 'conversation:a1'])
  })
})

const user = (words: string, minute: number, more: object = {}): Item => ({
  kind: 'user',
  text: words,
  at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  ...more,
})
const logged = (words: string, minute: number, said = words): Logged => ({
  text: words,
  said,
  key: 'a',
  at: Date.UTC(2026, 0, 1, 0, minute),
})

describe('what was sent', () => {
  it('is the words typed alone', () => {
    expect(wordsOf('Look [shot.png] here')).toBe('Look  here')
    expect(wordsOf('Notes on your reply:\n\n> x\ny\n\n(End of notes)\n\nDo it')).toBe('Do it')
    expect(wordsOf('See 《B》\n\n--- The conversation "B" (claude in /p), which')).toBe('See 《B》')
  })

  it('is each message once, in order, without those the user did not write', () => {
    const items = [
      user('go', 1),
      user('fix it', 2),
      user('worker done', 3, { source: 'orchestration' }),
      user('hello', 4, { source: 'peer', from: { agentId: 'b', title: 'B' } }),
      user('go', 6),
    ]
    expect(sentTexts([items], [logged('/mcp', 5)])).toEqual(['fix it', '/mcp', 'go'])
  })

  it('is as typed where a record has it as sent', () => {
    const log = [logged('See @conversation:b', 1, 'See 《B》')]
    expect(sentTexts([[user('See 《B》', 1)]], log)).toEqual(['See @conversation:b'])
  })
})

describe('the list kept here', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('has each message under its composer', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    })
    const send = (key: string, words: string) => toLog(key, outgoing(state(words)))()
    send('a', 'one')
    send('b', 'other')
    send('a', '/mcp')
    send('a', 'one')
    send('a', '  ')
    expect(sentFrom('a')).toEqual(['/mcp', 'one'])
    expect(sentFrom('b')).toEqual(['other'])
  })
})
