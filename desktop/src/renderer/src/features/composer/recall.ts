import { EditorSelection, type EditorState, StateEffect, StateField, type TransactionSpec } from '@codemirror/state'
import { messageWords } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { isNewComposer, useApp } from '@/store/app'
import { currentProject, projectOfAgent } from '@/store/currentProject'
import { addChips, type ChipData, chipsOf, inlineMentionChips, type Outgoing, segments } from './doc'

export interface Logged {
  text: string
  said: string
  key: string
  project?: string
  at: number
}

const LOG = 'aries.sentMessages'
const KEPT = 300
const LONGEST = 20_000

function readLog(): Logged[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LOG) ?? '[]')
    return Array.isArray(saved) ? (saved as Logged[]).filter((m) => typeof m?.text === 'string') : []
  } catch {
    return []
  }
}

function projectOf(key: string): string | undefined {
  const { agents, workspaces } = useApp.getState()
  if (key.startsWith('new:')) return workspaces[key.slice('new:'.length)]?.projectId
  if (isNewComposer(key)) return currentProject()
  return agents[key] && projectOfAgent(agents[key], workspaces)
}

export function toLog(key: string, out: Outgoing): () => void {
  const text = out.text.trim()
  const entry = { text, said: wordsOf(out.message), key, project: projectOf(key) }
  return () => {
    if (!text || text.length > LONGEST) return
    try {
      const rest = readLog().filter((m) => m.key !== key || m.text !== text)
      localStorage.setItem(LOG, JSON.stringify([...rest, { ...entry, at: Date.now() }].slice(-KEPT)))
    } catch {}
  }
}

export function wordsOf(message: string): string {
  return segments(messageWords(message))
    .map((s) => ('text' in s ? s.text : ''))
    .join('')
    .trim()
}

export function sentTexts(records: readonly (readonly Item[])[], log: readonly Logged[]): string[] {
  const all = log.map((m) => ({ said: m.said || m.text, at: m.at }))
  for (const items of records) {
    let at = 0
    for (const i of items) {
      if (i.kind !== 'user' || i.source || i.from) continue
      at = (i.at && Date.parse(i.at)) || at
      const said = wordsOf(i.text)
      if (said) all.push({ said, at })
    }
  }
  const same = (said: string) => said.replace(/\s+/g, ' ')
  const typed = new Map(log.map((m) => [same(m.said || m.text), m.text]))
  const sent = new Map<string, string>()
  for (const { said } of all.sort((a, b) => a.at - b.at)) {
    const id = same(said)
    sent.delete(id)
    sent.set(id, typed.get(id) ?? said)
  }
  return [...sent.values()]
}

export function sentFrom(key: string): string[] {
  const { agents, workspaces, timelines } = useApp.getState()
  if (!isNewComposer(key)) {
    return sentTexts(
      [timelines[key]?.items ?? []],
      readLog().filter((m) => m.key === key),
    )
  }
  const project = projectOf(key)
  return sentTexts(
    Object.values(agents)
      .filter((a) => !!project && projectOfAgent(a, workspaces) === project)
      .filter((a) => !a.lineage)
      .map((a) => timelines[a.id]?.items ?? []),
    readLog().filter((m) => m.project === project),
  )
}

interface Recall {
  texts: string[]
  at: number
  draft: { text: string; chips: { from: number; to: number; data: ChipData }[] }
}

const setRecall = StateEffect.define<Recall | null>()

export const recallField = StateField.define<Recall | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setRecall)) return e.value
    return tr.docChanged ? null : value
  },
})

export const recalling = (state: EditorState): boolean => !!state.field(recallField, false)

function show(state: EditorState, recall: Recall): TransactionSpec {
  const text = recall.texts[recall.at]
  return {
    changes: { from: 0, to: state.doc.length, insert: text },
    effects: [setRecall.of(recall), ...inlineMentionChips(text)],
    selection: EditorSelection.cursor(text.length),
    scrollIntoView: true,
  }
}

export function recallSpec(state: EditorState, up: boolean, sent: () => string[]): TransactionSpec | null {
  const { empty, head } = state.selection.main
  if (!empty) return null
  const now = state.field(recallField)
  const end = head === state.doc.length
  if (now) {
    if (up) return (end || head === 0) && now.at > 0 ? show(state, { ...now, at: now.at - 1 }) : null
    if (!end) return null
    if (now.at < now.texts.length - 1) return show(state, { ...now, at: now.at + 1 })
    const { text, chips } = now.draft
    return {
      changes: { from: 0, to: state.doc.length, insert: text },
      effects: [setRecall.of(null), addChips.of(chips)],
      selection: EditorSelection.cursor(text.length),
      scrollIntoView: true,
    }
  }
  if (!up || head !== 0) return null
  const chips = chipsOf(state)
  if (chips.some((c) => c.data.kind === 'attachment')) return null
  const text = state.doc.toString()
  const texts = sent()
  if (texts.at(-1) === text.trim()) texts.pop()
  return texts.length ? show(state, { texts, at: texts.length - 1, draft: { text, chips } }) : null
}
