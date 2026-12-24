// The composer's editor: CodeMirror made a rich editor with inline chips.
// Return sends,
// Shift+Return (and ⌘/⌥/⌃+Return, ⌃J) breaks the line, ⌃K takes the rest
// of the line, Tab takes a suggestion, ⇧⌘Return sends it the other way
// while the agent works, ⌃Return with messages queued sends the first of
// them now, ↑ and ↓ go through what was sent, Escape closes
// the suggestions or (in a conversation) stops the agent. Chips are atoms:
// an arrow stops on one, selecting it, Backspace takes it whole.
//
// Each composer (by key) keeps its state for as long as the app runs, so
// a draft keeps its chips, caret and undo history while another
// conversation is open.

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
  StateEffect,
  StateField,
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
import { modelDisplayParts } from '@aries/core/mentions'
import { useApp } from '@/store/app'
import { useConversation } from '../conversation/store'
import {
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
} from './doc'
import { markSvg } from './marks'
import { recallField, recallSpec, sentFrom } from './recall'

/** What the composer on screen with a key answers to; the editor's keys call these. */
export interface Handlers {
  submit(): void
  /** ⇧⌘Return: the other way from the setting while the agent works. */
  submitOther?(): void
  /** ⌃Return: the first queued message sent now; false with none queued (a new line then). */
  sendQueued?(): boolean
  /** Escape with no suggestions open: true when taken. */
  escape?(): boolean
  /** The suggestions' keys while they show: true when taken. */
  menu?(key: 'down' | 'up' | 'left' | 'right' | 'pick' | 'close'): boolean
  /** Tab in an empty composer: the agent's guess at the next message; true when taken. */
  takeSuggestion?(): boolean
  /** Files pasted into the editor. */
  paste?(files: File[]): void
  /** A chip pressed (with its document range when known). */
  openChip?(data: ChipData, range?: { from: number; to: number }): void
  changed?(state: EditorState): void
}

const handlers = new Map<string, Handlers>()

export function setHandlers(key: string, h: Handlers): () => void {
  handlers.set(key, h)
  return () => {
    if (handlers.get(key) === h) handlers.delete(key)
  }
}

const of = (state: EditorState): Handlers | undefined => handlers.get(state.facet(composerKey))

// ---------------------------------------------------------------------------
// Chips, drawn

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

/** The name a conversation's chip shows: as the sidebar names it. */
export function conversationLabel(agentId: string): string {
  const a = useApp.getState().agents[agentId]
  return a?.title || t('Conversation')
}

/** Formats an `@model:` chip into crisp non-redundant primary/secondary text for the inline pill. */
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
    return other.selected === this.selected && JSON.stringify(other.data) === JSON.stringify(this.data)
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
      // A file dims while it uploads.
      const mark = () => {
        const a = useConversation.getState().attachments[this.key]?.find((x) => x.id === d.id)
        el.classList.toggle('cm-chip-uploading', a?.kind === 'file' && a.status === 'uploading')
        el.classList.toggle('cm-chip-failed', a?.kind === 'file' && a.status === 'failed')
      }
      mark()
      this.unsubscribe = useConversation.subscribe(mark)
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

/**
 * What dictation makes of the words being said, as far as they go: shown at
 * the caret, grey and slanted, and no part of the text (it is replaced as
 * more is said, and by the words themselves when the speaker pauses).
 */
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

/** An arrow beside a chip stops on it first, selecting it; the next press goes past. */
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

// ---------------------------------------------------------------------------
// Keys

/** ↑ and ↓: the suggestions' while they show, else what was sent (`recall.ts`), else the caret's. */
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
    {
      key: 'Mod-Shift-Enter',
      run: (v) => {
        const h = of(v.state)
        if (h) runLater(() => (h.submitOther ?? h.submit)())
        return true
      },
    },
    // With nothing queued, a new line (below).
    { key: 'Ctrl-Enter', run: (v) => of(v.state)?.sendQueued?.() ?? false },
    // A new line: Claude Code's own keys for it too (⌥Return, ⌃J).
    ...['Shift-Enter', 'Mod-Enter', 'Alt-Enter', 'Ctrl-Enter', 'Ctrl-j'].map((key) => ({ key, run: insertNewline })),
    // macOS's ⌃K: the rest of the line, at its end the break after it.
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
  // Files dropped are attached by the window (`attach.ts`), not read into the text.
  drop(e) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files')
  },
  dragover(e) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files')
  },
})

const listener = EditorView.updateListener.of((u) => {
  if (u.docChanged || u.selectionSet) of(u.state)?.changed?.(u.state)
})

const theme = EditorView.theme({
  '&': { backgroundColor: 'transparent', fontSize: 'inherit' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '22px', overflowX: 'hidden' },
  '.cm-content': { padding: '3px 0', caretColor: 'var(--primary)', whiteSpace: 'pre-wrap' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '1.5px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 30%, transparent) !important',
  },
  '.cm-placeholder': { color: 'color-mix(in oklab, var(--muted-foreground) 78%, transparent)' },
  '.cm-unsettled': { color: 'var(--muted-foreground)', fontStyle: 'italic' },
  // Words are coming: nothing asks for them any more.
  '.cm-content:has(.cm-unsettled) .cm-placeholder': { display: 'none' },
})

/** What every composer state is made with (portable between views: no view's closures in it). */
export const placeholderSlot = new Compartment()
export const attributesSlot = new Compartment()

const base: Extension = [
  history(),
  // Undo brings a deleted chip back with its character.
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
]

const sessions = new Map<string, EditorState>()

/** Composer `key`'s state, made with `text` the first time. */
export function session(key: string, text: () => string): EditorState {
  let s = sessions.get(key)
  if (!s) {
    s = createState(key, text(), base)
    sessions.set(key, s)
  }
  return s
}

export const existingSession = (key: string): EditorState | undefined => sessions.get(key)

/** The views on screen, by key: an edit to a key's state goes through its view when it has one. */
const views = new Map<string, EditorView>()

export function bindView(key: string, view: EditorView): () => void {
  views.set(key, view)
  return () => {
    if (views.get(key) === view) {
      sessions.set(key, view.state)
      views.delete(key)
    }
  }
}

export const viewOf = (key: string): EditorView | undefined => views.get(key)

/** Composer `key`'s state now: its view's when on screen. */
export const stateOf = (key: string): EditorState | undefined => views.get(key)?.state ?? sessions.get(key)

/** An edit to composer `key`, on screen or not (`spec` from its state now). */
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
  sessions.set(key, next)
  of(next)?.changed?.(next)
}

/** Placeholder and accessible name for a view (they change with the agent's state). */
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
