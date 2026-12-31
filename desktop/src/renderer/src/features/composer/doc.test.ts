import { EditorState, type TransactionSpec } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  addChips,
  beforeCaret,
  chipField,
  chipName,
  chipsOf,
  createState,
  draftChangeSpec,
  insertChipsSpec,
  insertMentionSpec,
  isEmpty,
  isImageName,
  OBJECT,
  outgoing,
  prependPartsSpec,
  segments,
  triggerOf,
} from './doc'

const state = (text = '') =>
  EditorState.create({ doc: text, selection: { anchor: text.length }, extensions: [chipField] })
const apply = (s: EditorState, spec: TransactionSpec) => s.update(spec).state

describe('the composer document', () => {
  it('sends its text, mentions and attachments in order', () => {
    let s = state('Look at ')
    s = apply(s, insertMentionSpec(8, 8, 'src/main.rs', false))
    s = apply(s, { changes: { from: s.doc.length, insert: 'and ' }, selection: { anchor: s.doc.length + 4 } })
    s = apply(
      s,
      insertChipsSpec(s, [{ kind: 'attachment', id: 'img-1', type: 'image', name: 'shot.png', mime: 'image/png' }]),
    )
    s = apply(s, { changes: { from: s.doc.length, insert: '\nthen' } })
    expect(outgoing(s)).toEqual({
      text: 'Look at @src/main.rs and \nthen',
      attachments: ['img-1'],
      message: 'Look at @src/main.rs and [shot.png]\nthen',
      conversations: [],
    })
  })

  it('names another conversation in the message and lists it', () => {
    let s = state('See ')
    s = apply(s, insertMentionSpec(4, 4, 'conversation:a1', false))
    const out = outgoing(s, () => 'Fix the login')
    expect(out.message).toBe('See 《Fix the login》 ')
    expect(out.conversations).toEqual(['a1'])
    expect(out.text).toBe('See @conversation:a1 ')
  })

  it('keeps @model mention chips across drafts and formats them cleanly in outgoing messages', () => {
    let s = state('')
    s = apply(s, insertMentionSpec(0, 0, 'model:codex:gpt-5.4', false))
    s = apply(s, { changes: { from: s.doc.length, insert: 'review auth.ts' } })
    const out = outgoing(
      s,
      () => '',
      (path) => (path === 'model:codex:gpt-5.4' ? 'Codex:gpt-5.4' : path),
    )
    expect(out.text).toBe('@model:codex:gpt-5.4 review auth.ts')
    expect(out.message).toBe('@Codex:gpt-5.4 review auth.ts')
    const restored = createState('a', '@model:codex:gpt-5.4 check this', [])
    expect(chipsOf(restored)).toHaveLength(1)
  })

  it('keeps text typed at a chip edge outside it', () => {
    let s = state('')
    s = apply(
      s,
      insertChipsSpec(s, [{ kind: 'attachment', id: 'x', type: 'file', name: 'a.pdf', mime: 'application/pdf' }]),
    )
    s = apply(s, { changes: { from: 1, insert: ' after' } })
    s = apply(s, { changes: { from: 0, insert: 'before ' } })
    expect(chipsOf(s)).toHaveLength(1)
    expect(outgoing(s).message).toBe('before [a.pdf] after')
  })

  it('drops a chip whose character is deleted', () => {
    let s = state('')
    s = apply(s, insertChipsSpec(s, [{ kind: 'attachment', id: 'x', type: 'image', name: 'a.png', mime: 'image/png' }]))
    s = apply(s, { changes: { from: 0, to: 1 } })
    expect(chipsOf(s)).toHaveLength(0)
    expect(isEmpty(outgoing(s))).toBe(true)
  })

  it('puts a queued message back ahead of what is written, its chips where they stood', () => {
    let s = state('later')
    s = apply(
      s,
      prependPartsSpec(s, [
        { text: 'see ' },
        { chip: { kind: 'attachment', id: 'a', type: 'image', name: 'shot.png', mime: 'image/png' } },
        { text: ' here' },
      ])!,
    )
    expect(outgoing(s).message).toBe('see [shot.png] here\nlater')
    expect(outgoing(s).attachments).toEqual(['a'])

    let withConv = state('draft')
    withConv = apply(
      withConv,
      prependPartsSpec(withConv, [
        { text: 'see ' },
        { chip: { kind: 'mention', path: 'conversation:c1', dir: false } },
      ])!,
    )
    expect(outgoing(withConv, () => 'Fix login')).toEqual({
      text: 'see @conversation:c1\ndraft',
      attachments: [],
      message: 'see 《Fix login》\ndraft',
      conversations: ['c1'],
    })
    expect(prependPartsSpec(withConv, [])).toBeNull()
  })

  it('reads what the caret asks for', () => {
    expect(triggerOf('/compact now')).toBeNull()
    expect(triggerOf('/comp')).toEqual({ kind: 'slash', query: 'comp', start: true })
    expect(triggerOf('fix it /rev')).toEqual({ kind: 'slash', query: 'rev' })
    expect(triggerOf('不好，/')).toEqual({ kind: 'slash', query: '' })
    expect(triggerOf('、co')).toBeNull()
    expect(triggerOf('see /Users/leo')).toBeNull()
    expect(triggerOf('src/main')).toBeNull()
    expect(triggerOf('read @src/ma')).toEqual({ kind: 'mention', query: 'src/ma' })
    expect(triggerOf(`x${OBJECT}@q`)).toEqual({ kind: 'mention', query: 'q' })
    expect(triggerOf('mail me@x')).toBeNull()
    let s = state('Look at ')
    s = apply(s, insertMentionSpec(8, 8, 'a b.md', false))
    expect(beforeCaret(s)?.before).toBe(`Look at ${OBJECT} `)
  })

  it('reads a sent message back as text and chips', () => {
    expect(segments('Look at [shot.png] and [林晗 简历.pdf]this')).toEqual([
      { text: 'Look at ' },
      { chip: 'shot.png' },
      { text: ' and ' },
      { chip: '林晗 简历.pdf' },
      { text: 'this' },
    ])
    expect(segments('a[0] = [1, 2] and [x](y.md)')).toEqual([{ text: 'a[0] = [1, 2] and [x](y.md)' }])
    expect(segments('[Image #1] hi')).toEqual([{ chip: 'Image #1' }, { text: ' hi' }])
    expect(isImageName('Shot.PNG') && !isImageName('a.pdf')).toBe(true)
  })

  it('shortens a long name keeping its start and extension', () => {
    expect(chipName('image.png')).toBe('image.png')
    expect(chipName('21D3845F-4805-4849-AF02-D5B3D4CB18AA.png')).toBe('21D3845F-4805-…B18AA.png')
  })
})

describe('a draft changed from elsewhere', () => {
  it('keeps the chips outside the change', () => {
    let s = state('look ')
    s = apply(s, insertChipsSpec(s, [{ kind: 'attachment', id: 'a', type: 'image', name: 'a.png', mime: 'image/png' }]))
    s = apply(s, { changes: { from: s.doc.length, insert: ' here' } })
    s = apply(s, draftChangeSpec(s, '> said\nlook  here') ?? {})
    expect(outgoing(s).message).toBe('> said\nlook [a.png] here')
    s = apply(s, draftChangeSpec(s, '> said\nlook  here\n\nagain') ?? {})
    expect(outgoing(s).message).toBe('> said\nlook [a.png] here\n\nagain')
    expect(chipsOf(s)).toHaveLength(1)
  })

  it('keeps the conversations a draft from another window mentions', () => {
    const named = (s: EditorState) => outgoing(s, () => 'Fix the tests').message
    const text = 'As in @conversation:3f2a-9 '
    expect(named(createState('a', text, []))).toBe('As in 《Fix the tests》 ')
    let s = state('As in @')
    s = apply(s, draftChangeSpec(s, text) ?? {})
    expect(named(s)).toBe('As in 《Fix the tests》 ')
    s = apply(s, draftChangeSpec(s, `${text}and here`) ?? {})
    expect(named(s)).toBe('As in 《Fix the tests》 and here')
    expect(chipsOf(s)).toHaveLength(1)
  })
})

describe('undo', () => {
  it('brings a deleted chip back', async () => {
    const { history, undo, invertedEffects, isolateHistory } = await import('@codemirror/commands')
    const { deletedChips } = await import('./doc')
    let s = EditorState.create({
      doc: 'a ',
      selection: { anchor: 2 },
      extensions: [chipField, history(), invertedEffects.of(deletedChips)],
    })
    s = apply(s, insertChipsSpec(s, [{ kind: 'attachment', id: 'x', type: 'image', name: 'x.png', mime: 'image/png' }]))
    s = apply(s, { changes: { from: 2, to: 3 }, userEvent: 'delete', annotations: isolateHistory.of('before') })
    expect(chipsOf(s)).toHaveLength(0)
    let next: EditorState | null = null
    undo({ state: s, dispatch: (tr) => (next = tr.state) })
    expect(next && chipsOf(next as EditorState).map((c) => c.data)).toEqual([
      { kind: 'attachment', id: 'x', type: 'image', name: 'x.png', mime: 'image/png' },
    ])
  })

  it('leaves a chip single when text typed at its edge is undone', async () => {
    const { history, undo, invertedEffects, isolateHistory } = await import('@codemirror/commands')
    const { deletedChips } = await import('./doc')
    const chip = (id: string) => ({
      kind: 'attachment' as const,
      id,
      type: 'image' as const,
      name: `${id}.png`,
      mime: 'image/png',
    })
    let s = EditorState.create({ doc: '', extensions: [chipField, history(), invertedEffects.of(deletedChips)] })
    s = apply(s, insertChipsSpec(s, [chip('a')]))
    s = apply(s, {
      changes: { from: 1, insert: 'x' },
      selection: { anchor: 2 },
      userEvent: 'input.type',
      annotations: isolateHistory.of('before'),
    })
    undo({ state: s, dispatch: (tr) => (s = tr.state) })
    expect(outgoing(s).attachments).toEqual(['a'])
    s = apply(s, { selection: { anchor: s.doc.length } })
    s = apply(s, insertChipsSpec(s, [chip('b')]))
    expect(chipsOf(s).map((c) => c.from)).toEqual([0, 1])
    expect(outgoing(s).attachments).toEqual(['a', 'b'])
  })

  it('takes a chip added twice at one place once', () => {
    let s = state('')
    const data = { kind: 'attachment' as const, id: 'a', type: 'image' as const, name: 'a.png', mime: 'image/png' }
    s = apply(s, insertChipsSpec(s, [data]))
    s = apply(s, { effects: addChips.of([{ from: 0, to: 1, data }]) })
    expect(chipsOf(s)).toHaveLength(1)
  })
})
