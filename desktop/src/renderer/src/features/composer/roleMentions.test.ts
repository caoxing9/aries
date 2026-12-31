import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state'
import { type DecorationSet, EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { parseLeadingModelMentions } from '@aries/core/mentions'
import type { AgentRole, Provider } from '@aries/core/model'
import { chipsOf, insertChipsSpec, insertMentionSpec, outgoing } from './doc'
import { clearSessions, roleMentionDecorations, roleMentionsSlot, session } from './editor'

function makeProviders(roles: { codex?: AgentRole[]; gemini?: AgentRole[] }): Provider[] {
  return [
    {
      id: 'codex',
      family: 'codex',
      label: 'Codex',
      status: 'ready',
      enabled: true,
      signedIn: true,
      models: [
        { id: 'gpt-5.4', label: 'GPT-5.4', description: '', isDefault: true, thinking: [] },
        { id: 'o4-mini', label: 'o4-mini', description: '', isDefault: false, thinking: [] },
      ],
      modes: [],
      roles: roles.codex ?? [],
    },
    {
      id: 'gemini',
      family: 'gemini',
      label: 'Gemini',
      status: 'ready',
      enabled: true,
      signedIn: true,
      models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', description: '', isDefault: true, thinking: [] }],
      modes: [],
      roles: roles.gemini ?? [],
    },
  ]
}

const reviewer: AgentRole = { id: 'r-1', name: 'reviewer', provider: 'codex', model: 'o4-mini', icon: '🔍' }
const frontend: AgentRole = { id: 'r-2', name: '前端开发', provider: 'gemini', icon: '🎨' }

const apply = (state: EditorState, spec: TransactionSpec): EditorState => state.update(spec).state

function roleMarksOf(state: EditorState) {
  const out: { from: number; to: number; text: string; title: string }[] = []
  for (const entry of state.facet(EditorView.decorations)) {
    if (typeof entry === 'function') continue
    ;(entry as DecorationSet).between(0, state.doc.length, (from, to, value) => {
      const spec = value.spec as { class?: string; attributes?: { title?: string } }
      if (spec.class === 'role-mention') {
        out.push({ from, to, text: state.doc.sliceString(from, to), title: spec.attributes?.title ?? '' })
      }
    })
  }
  return out
}

afterEach(() => clearSessions())

describe('composer inline @role mention decorations', () => {
  it('marks Chinese and Latin role mentions with accurate UTF-16 offsets and tooltips without altering outgoing text or dispatch', () => {
    const providers = makeProviders({ codex: [reviewer], gemini: [frontend] })
    const sentence = '🔎 请 @reviewer @前端开发，核对缓存过期提示。'
    const s = apply(
      session('zh-roles', () => sentence),
      { effects: roleMentionsSlot.reconfigure(roleMentionDecorations(providers)) },
    )

    expect(s.doc.toString()).toBe(sentence)
    expect(outgoing(s).message).toBe(sentence)
    expect(parseLeadingModelMentions(outgoing(s).message, providers)).toBeNull()
    expect(roleMarksOf(s)).toEqual([
      {
        from: sentence.indexOf('@reviewer'),
        to: sentence.indexOf('@reviewer') + '@reviewer'.length,
        text: '@reviewer',
        title: 'Codex · o4-mini',
      },
      {
        from: sentence.indexOf('@前端开发'),
        to: sentence.indexOf('@前端开发') + '@前端开发'.length,
        text: '@前端开发',
        title: 'Gemini 2.5 Pro',
      },
    ])

    const updated = apply(s, {
      effects: roleMentionsSlot.reconfigure(
        roleMentionDecorations(makeProviders({ codex: [{ ...reviewer, model: 'gpt-5.4' }], gemini: [] })),
      ),
    })
    expect(roleMarksOf(updated)).toEqual([
      {
        from: sentence.indexOf('@reviewer'),
        to: sentence.indexOf('@reviewer') + '@reviewer'.length,
        text: '@reviewer',
        title: 'Codex · GPT-5.4',
      },
    ])
  })

  it('skips emails, unknown/suffixed roles, non-role models, and overlapping chips while preserving cursor-move stability', () => {
    const providers = makeProviders({ codex: [reviewer], gemini: [frontend] })
    let s = apply(
      session('mixed-chips', () => '发给 dev@reviewer.com、@unknown、@reviewer2、@codex:gpt-5.4，再看 '),
      { effects: roleMentionsSlot.reconfigure(roleMentionDecorations(providers)) },
    )
    s = apply(s, insertMentionSpec(s.doc.length, s.doc.length, 'reviewer', false))
    s = apply(s, insertMentionSpec(s.doc.length, s.doc.length, 'model:codex:gpt-5.4', false))
    s = apply(s, insertMentionSpec(s.doc.length, s.doc.length, 'conversation:c1', false))
    s = apply(
      s,
      insertChipsSpec(s, [{ kind: 'attachment', id: 'img-1', type: 'image', name: 'shot.png', mime: 'image/png' }]),
    )
    s = apply(s, { changes: { from: s.doc.length, insert: '@reviewer、@前端开发！' } })

    expect(chipsOf(s)).toHaveLength(4)
    expect(outgoing(s).attachments).toEqual(['img-1'])
    expect(outgoing(s).conversations).toEqual(['c1'])
    expect(roleMarksOf(s).map((m) => m.text)).toEqual(['@reviewer', '@前端开发'])

    const decosBefore = s.facet(EditorView.decorations)
    const moved = apply(s, { selection: EditorSelection.cursor(2) })
    expect(moved.facet(EditorView.decorations)).toEqual(decosBefore)
  })
})
