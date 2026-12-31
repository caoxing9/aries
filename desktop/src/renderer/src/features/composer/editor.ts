import {
  defaultKeymap,
  deleteToLineEnd,
  history,
  historyKeymap,
  insertNewline,
  invertedEffects,
} from '@codemirror/commands'
import {
  Compartment,
  EditorSelection,
  type EditorState,
  type Extension,
  Prec,
  type Range,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder as placeholderExt,
  WidgetType,
} from '@codemirror/view'
import { t } from '@/i18n'
import { mentionTargetDisplayParts, modelDisplayParts, splitModelMentions } from '@aries/core/mentions'
import type { Provider } from '@aries/core/model'
import { useApp } from '@/store/app'
import { useConversation } from '../conversation/store'
import {
  beforeCaret,
  type ChipData,
  chipField,
  chipName,
  chipsOf,
  composerKey,
  CONVERSATION,
  createState,
  deletedChips,
  MODEL,
  parseModelMentionPath,
  triggerOf,
} from './doc'
import { markSvg } from './marks'
import { recallField, recalling, recallSpec, sentFrom } from './recall'

export interface Handlers {
  submit(): void
  submitAs?(how: 'inverted' | 'interrupt'): void
  sendQueued?(): boolean
  escape?(): boolean
  menu?(key: 'down' | 'up' | 'left' | 'right' | 'pick' | 'close'): boolean
  takeSuggestion?(): boolean
  paste?(files: File[]): void
  openChip?(data: ChipData, range?: { from: number; to: number }): void
  changed?(state: EditorState, docChanged?: boolean): void
}

const handlers = new Map<string, Handlers>()

export function setHandlers(key: string, h: Handlers): () => void {
  handlers.set(key, h)
  return () => {
    if (handlers.get(key) === h) handlers.delete(key)
  }
}

const of = (state: EditorState): Handlers | undefined => handlers.get(state.facet(composerKey))

const SVG: Record<string, string> = {
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  image:
    '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  model:
    '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/>',
}

function glyph(name: string, size: number): SVGElement {
  const wrap = document.createElement('span')
  wrap.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SVG[name]}</svg>`
  return wrap.firstChild as SVGElement
}

export function conversationLabel(agentId: string): string {
  const a = useApp.getState().agents[agentId]
  return a?.title || t('Conversation')
}

function modelChipParts(path: string): {
  providerId: string
  primary: string
  secondary?: string
  switchable: boolean
} | null {
  const parsed = parseModelMentionPath(path)
  if (!parsed) return null
  const providers = useApp.getState().providers
  const p = providers.find((x) => x.id === parsed.provider)
  const parts = modelDisplayParts(parsed.provider, parsed.model, providers)
  return {
    providerId: parts.providerId,
    primary: parts.primary,
    secondary: parts.secondary,
    switchable: (p?.models.length ?? 0) > 1,
  }
}

function providerGlyph(providerId: string): HTMLElement {
  const { family, svg, badge } = markSvg(providerId, useApp.getState().providers)
  if (!svg) return glyph('model', 12) as unknown as HTMLElement
  const span = document.createElement('span')
  span.className = `cm-chip-brand cm-chip-brand-${family}${badge ? ' cm-chip-brand-has-badge' : ''}`
  span.setAttribute('aria-hidden', 'true')
  span.innerHTML = svg
  if (badge) {
    const pill = document.createElement('span')
    pill.className = 'cm-chip-brand-badge'
    pill.textContent = badge
    span.append(pill)
  }
  return span
}

export function sameChipData(a: ChipData, b: ChipData): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'mention' && b.kind === 'mention') return a.path === b.path && a.dir === b.dir
  if (a.kind === 'attachment' && b.kind === 'attachment') {
    return a.id === b.id && a.type === b.type && a.name === b.name && a.mime === b.mime
  }
  return false
}

const chipWatchers = new Map<string, Map<string, Set<() => void>>>()
let chipUnsubscribe: (() => void) | null = null

function watchAttachmentStatus(key: string, id: string, cb: () => void): () => void {
  let byId = chipWatchers.get(key)
  if (!byId) {
    byId = new Map()
    chipWatchers.set(key, byId)
  }
  let callbacks = byId.get(id)
  if (!callbacks) {
    callbacks = new Set()
    byId.set(id, callbacks)
  }
  callbacks.add(cb)
  if (!chipUnsubscribe) {
    chipUnsubscribe = useConversation.subscribe((s, prev) => {
      if (s.attachments === prev.attachments) return
      for (const [k, watchersById] of chipWatchers) {
        if (s.attachments[k] === prev.attachments[k]) continue
        for (const fns of watchersById.values()) {
          for (const fn of fns) fn()
        }
      }
    })
  }
  return () => {
    const curById = chipWatchers.get(key)
    const curSet = curById?.get(id)
    if (curSet) {
      curSet.delete(cb)
      if (curSet.size === 0) curById!.delete(id)
      if (curById!.size === 0) chipWatchers.delete(key)
    }
    if (chipWatchers.size === 0 && chipUnsubscribe) {
      chipUnsubscribe()
      chipUnsubscribe = null
    }
  }
}

class ChipWidget extends WidgetType {
  private unsubscribe?: () => void
  constructor(
    readonly data: ChipData,
    readonly selected: boolean,
    readonly key: string,
  ) {
    super()
  }
  eq(other: ChipWidget): boolean {
    return other.selected === this.selected && other.key === this.key && sameChipData(other.data, this.data)
  }
  toDOM(view: EditorView): HTMLElement {
    const d = this.data
    const el = document.createElement('span')
    el.className = `cm-chip${this.selected ? ' cm-chip-selected' : ''}`
    if (d.kind === 'attachment') {
      el.classList.add('cm-chip-attachment')
      el.setAttribute('role', 'button')
      el.setAttribute('aria-label', d.name)
      el.title = d.name
      const image = d.type === 'image' ? this.thumb(d.id) : null
      if (image) {
        const img = document.createElement('img')
        img.src = image
        img.alt = ''
        el.append(img)
      } else el.append(glyph(d.type === 'image' ? 'image' : 'file', 13))
      const name = document.createElement('span')
      name.textContent = chipName(d.name)
      el.append(name)
      const mark = () => {
        const a = useConversation.getState().attachments[this.key]?.find((x) => x.id === d.id)
        el.classList.toggle('cm-chip-uploading', a?.kind === 'file' && a.status === 'uploading')
        el.classList.toggle('cm-chip-failed', a?.kind === 'file' && a.status === 'failed')
      }
      mark()
      this.unsubscribe = watchAttachmentStatus(this.key, d.id, mark)
      el.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      el.addEventListener('click', (e) => {
        e.preventDefault()
        of(view.state)?.openChip?.(d)
      })
    } else {
      el.classList.add('cm-chip-mention')
      const model = d.path.startsWith(MODEL) ? modelChipParts(d.path) : null
      if (model) {
        el.classList.add('cm-chip-model')
        const fullLabel = model.secondary ? `${model.primary} · ${model.secondary}` : model.primary
        el.setAttribute('aria-label', fullLabel)
        el.title = model.switchable ? `${fullLabel} · ${t('Click to switch model')}` : fullLabel
        el.append(providerGlyph(model.providerId))
        const primary = document.createElement('span')
        primary.className = 'cm-chip-model-primary'
        primary.textContent = model.primary
        el.append(primary)
        if (model.secondary) {
          const sep = document.createElement('span')
          sep.className = 'cm-chip-model-sep'
          sep.textContent = '·'
          const sec = document.createElement('span')
          sec.className = 'cm-chip-model-secondary'
          sec.textContent = model.secondary
          el.append(sep, sec)
        }
        if (model.switchable) {
          el.classList.add('cm-chip-model-switchable')
          el.setAttribute('role', 'button')
          el.addEventListener('mousedown', (e) => {
            e.preventDefault()
            e.stopPropagation()
          })
          el.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            const pos = view.posAtDOM(el)
            const hit =
              chipsOf(view.state).find((c) => c.from <= pos && pos <= c.to && c.data.kind === 'mention') ??
              chipsOf(view.state).find((c) => c.data.kind === 'mention' && c.data.path === d.path)
            of(view.state)?.openChip?.(d, hit ? { from: hit.from, to: hit.to } : undefined)
          })
        }
      } else {
        const conversation = d.path.startsWith(CONVERSATION)
          ? conversationLabel(d.path.slice(CONVERSATION.length))
          : null
        const tail = d.path.replace(/\/+$/, '').split('/').pop() || d.path
        el.setAttribute('aria-label', conversation ?? d.path)
        el.title = conversation ?? d.path
        el.append(glyph(conversation !== null ? 'bot' : d.dir ? 'folder' : 'file', 12))
        const name = document.createElement('span')
        name.textContent = conversation ?? chipName(d.dir ? `${tail}/` : tail)
        if (conversation === null) name.className = 'cm-chip-mono'
        el.append(name)
      }
    }
    return el
  }
  destroy(): void {
    this.unsubscribe?.()
  }
  ignoreEvent(): boolean {
    return true
  }
  private thumb(id: string): string | null {
    const a = useConversation.getState().attachments[this.key]?.find((x) => x.id === id)
    return a?.kind === 'image' ? a.url : null
  }
}

export function roleMentionDecorations(providers: readonly Provider[]): Extension {
  if (!providers.some((p) => p.roles?.length)) return []
  return EditorView.decorations.compute(['doc', chipField], (state): DecorationSet => {
    const text = state.doc.toString()
    if (!text.includes('@')) return Decoration.none
    const chips = state.field(chipField)
    const marks = new Map<string, Decoration>()
    const ranges: Range<Decoration>[] = []
    let pos = 0
    for (const part of splitModelMentions(text, providers)) {
      if ('text' in part) {
        pos += part.text.length
        continue
      }
      const from = pos
      const to = pos + part.raw.length
      pos = to
      if (!part.mention.role) continue
      let overlapsChip = false
      chips.between(from, to, (cFrom, cTo) => {
        if (cFrom < to && cTo > from) {
          overlapsChip = true
          return false
        }
      })
      if (overlapsChip) continue
      const title = mentionTargetDisplayParts(part.mention, providers).full
      let mark = marks.get(title)
      if (!mark) {
        mark = Decoration.mark({
          class: 'role-mention',
          attributes: { title, 'data-testid': 'composer-role-mention' },
        })
        marks.set(title, mark)
      }
      ranges.push(mark.range(from, to))
    }
    return ranges.length ? Decoration.set(ranges) : Decoration.none
  })
}

const chipDecorations = EditorView.decorations.compute([chipField, 'selection'], (state): DecorationSet => {
  const sel = state.selection.main
  const key = state.facet(composerKey)
  return Decoration.set(
    chipsOf(state).map((c) =>
      Decoration.replace({
        widget: new ChipWidget(c.data, !sel.empty && sel.from <= c.from && sel.to >= c.to, key),
      }).range(c.from, c.to),
    ),
  )
})

export const setUnsettled = StateEffect.define<string>()

const unsettledField = StateField.define<string>({
  create: () => '',
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setUnsettled) ? e.value : v), value),
})

class UnsettledWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }
  eq(other: UnsettledWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-unsettled'
    span.textContent = this.text
    return span
  }
}

const unsettledDecorations = EditorView.decorations.compute([unsettledField, 'selection'], (state): DecorationSet => {
  const text = state.field(unsettledField)
  if (!text) return Decoration.none
  return Decoration.set(
    Decoration.widget({ widget: new UnsettledWidget(text), side: 1 }).range(state.selection.main.from),
  )
})

const atomic = EditorView.atomicRanges.of((view) => view.state.field(chipField))

function stepOverChip(forward: boolean) {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main
    const chips = chipsOf(view.state)
    if (!sel.empty) {
      const on = chips.find((c) => c.from === sel.from && c.to === sel.to)
      if (!on) return false
      view.dispatch({ selection: EditorSelection.cursor(forward ? on.to : on.from), scrollIntoView: true })
      return true
    }
    const next = chips.find((c) => (forward ? c.from === sel.head : c.to === sel.head))
    if (!next) return false
    view.dispatch({ selection: EditorSelection.range(next.from, next.to) })
    return true
  }
}

function upOrDown(key: 'up' | 'down') {
  return (view: EditorView): boolean => {
    if (of(view.state)?.menu?.(key)) return true
    const spec = recallSpec(view.state, key === 'up', () => sentFrom(view.state.facet(composerKey)))
    if (spec) view.dispatch(spec)
    return !!spec
  }
}

const runLater = (fn: () => void) => queueMicrotask(fn)

const keys = Prec.highest(
  keymap.of([
    { key: 'ArrowDown', run: upOrDown('down') },
    { key: 'Ctrl-n', run: upOrDown('down') },
    { key: 'ArrowUp', run: upOrDown('up') },
    { key: 'Ctrl-p', run: upOrDown('up') },
    { key: 'ArrowLeft', run: (v) => (of(v.state)?.menu?.('left') ? true : stepOverChip(false)(v)) },
    { key: 'ArrowRight', run: (v) => (of(v.state)?.menu?.('right') ? true : stepOverChip(true)(v)) },
    {
      key: 'Tab',
      run: (v) => {
        const h = of(v.state)
        if (h?.menu?.('pick')) return true
        return h?.takeSuggestion?.() ?? false
      },
    },
    {
      key: 'Enter',
      run: (v) => {
        const h = of(v.state)
        if (h?.menu?.('pick')) return true
        if (h) runLater(() => h.submit())
        return true
      },
    },
    ...(
      [
        ['Mod-Shift-Enter', 'inverted'],
        ['Mod-Alt-Enter', 'interrupt'],
      ] as const
    ).map(([key, how]) => ({
      key,
      run: (v: EditorView) => {
        const h = of(v.state)
        if (h) runLater(() => (h.submitAs ? h.submitAs(how) : h.submit()))
        return true
      },
    })),
    { key: 'Ctrl-Enter', run: (v) => of(v.state)?.sendQueued?.() ?? false },
    ...['Shift-Enter', 'Mod-Enter', 'Alt-Enter', 'Ctrl-Enter', 'Ctrl-j'].map((key) => ({ key, run: insertNewline })),
    { key: 'Ctrl-k', run: deleteToLineEnd },
    {
      key: 'Escape',
      run: (v) => {
        const h = of(v.state)
        if (h?.menu?.('close')) return true
        return h?.escape?.() ?? false
      },
    },
  ]),
)

const events = EditorView.domEventHandlers({
  paste(e, view) {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (!files.length) return false
    e.preventDefault()
    of(view.state)?.paste?.(files)
    return true
  },
  drop(e) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files')
  },
  dragover(e) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files')
  },
})

const selectionWatchers = new Map<string, Set<() => void>>()

export function onComposerSelectionChange(key: string, cb: () => void): () => void {
  let watchers = selectionWatchers.get(key)
  if (!watchers) {
    watchers = new Set()
    selectionWatchers.set(key, watchers)
  }
  watchers.add(cb)
  return () => {
    const cur = selectionWatchers.get(key)
    if (!cur) return
    cur.delete(cb)
    if (cur.size === 0) selectionWatchers.delete(key)
  }
}

export function triggerKeyOf(state: EditorState): string | null {
  if (recalling(state)) return null
  const caret = beforeCaret(state)
  const trigger = caret ? triggerOf(caret.before) : null
  if (!caret || !trigger) return null
  const from = caret.head - trigger.query.length - 1
  const start = trigger.kind === 'slash' && !!trigger.start
  return `${trigger.kind}:${from}:${start ? '^' : ''}${trigger.query}`
}

export function shouldNotifyComposerChange(
  startState: EditorState,
  nextState: EditorState,
  docChanged: boolean,
  selectionSet: boolean,
): boolean {
  if (docChanged) return true
  if (recalling(startState) !== recalling(nextState)) return true
  if (!selectionSet) return false
  return triggerKeyOf(startState) !== triggerKeyOf(nextState)
}

const listener = EditorView.updateListener.of((u) => {
  if (u.selectionSet) {
    const watchers = selectionWatchers.get(u.state.facet(composerKey))
    if (watchers) {
      for (const cb of [...watchers]) cb()
    }
  }
  if (shouldNotifyComposerChange(u.startState, u.state, u.docChanged, u.selectionSet)) {
    of(u.state)?.changed?.(u.state, u.docChanged)
  }
})

const theme = EditorView.theme({
  '&': { backgroundColor: 'transparent', fontSize: 'inherit' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'var(--text-lg--line-height)', overflowX: 'hidden' },
  '.cm-content': { padding: '3px 0', caretColor: 'var(--primary)', whiteSpace: 'pre-wrap' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '1.5px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 30%, transparent) !important',
  },
  '.cm-placeholder': { color: 'color-mix(in oklab, var(--muted-foreground) 78%, transparent)' },
  '.cm-unsettled': { color: 'var(--muted-foreground)', fontStyle: 'italic' },
  '.cm-content:has(.cm-unsettled) .cm-placeholder': { display: 'none' },
})

export const placeholderSlot = new Compartment()
export const attributesSlot = new Compartment()
export const roleMentionsSlot = new Compartment()

const base: Extension = [
  history(),
  invertedEffects.of(deletedChips),
  keys,
  keymap.of([...historyKeymap, ...defaultKeymap]),
  events,
  listener,
  chipDecorations,
  unsettledField,
  unsettledDecorations,
  recallField,
  atomic,
  theme,
  EditorView.lineWrapping,
  EditorView.contentAttributes.of({
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'off',
    'data-testid': 'composer',
  }),
  placeholderSlot.of([]),
  attributesSlot.of([]),
  roleMentionsSlot.of([]),
]

const MAX_SESSIONS = 20
const sessions = new Map<string, EditorState>()
const views = new Map<string, EditorView>()

function storeSession(key: string, state: EditorState): void {
  sessions.delete(key)
  sessions.set(key, state)
  if (sessions.size <= MAX_SESSIONS) return
  for (const oldest of sessions.keys()) {
    if (sessions.size <= MAX_SESSIONS) break
    if (views.has(oldest)) continue
    sessions.delete(oldest)
  }
}

export function session(key: string, text: () => string): EditorState {
  let s = sessions.get(key)
  if (!s) {
    s = createState(key, text(), base)
  }
  storeSession(key, s)
  return s
}

export const existingSession = (key: string): EditorState | undefined => sessions.get(key)

export const sessionCount = (): number => sessions.size

export function clearSessions(): void {
  sessions.clear()
}

useApp.subscribe((s, prev) => {
  if (s.agents === prev.agents) return
  for (const id of Object.keys(prev.agents)) {
    if (!(id in s.agents) && !views.has(id)) sessions.delete(id)
  }
})

export function bindView(key: string, view: EditorView): () => void {
  views.set(key, view)
  return () => {
    if (views.get(key) === view) {
      storeSession(key, view.state)
      views.delete(key)
    }
  }
}

export const viewOf = (key: string): EditorView | undefined => views.get(key)

export const stateOf = (key: string): EditorState | undefined => views.get(key)?.state ?? sessions.get(key)

export function edit(
  key: string,
  spec: (state: EditorState) => Parameters<EditorView['dispatch']>[0] | null,
  text = '',
): void {
  const view = views.get(key)
  if (view) {
    const s = spec(view.state)
    if (s) view.dispatch(s)
    return
  }
  const state = session(key, () => text)
  const s = spec(state)
  if (!s) return
  const next = state.update(s).state
  storeSession(key, next)
  of(next)?.changed?.(next, true)
}

export function configureRoleMentions(view: EditorView, providers: readonly Provider[]): void {
  view.dispatch({
    effects: roleMentionsSlot.reconfigure(roleMentionDecorations(providers)),
    annotations: Transaction.addToHistory.of(false),
  })
}

export function configure(view: EditorView, placeholder: string, label: string): void {
  view.dispatch({
    effects: [
      placeholderSlot.reconfigure(placeholder ? placeholderExt(placeholder) : []),
      attributesSlot.reconfigure(
        EditorView.contentAttributes.of({
          'aria-label': label,
          placeholder,
          'aria-placeholder': placeholder,
          role: 'textbox',
          'aria-multiline': 'true',
        }),
      ),
    ],
  })
}
