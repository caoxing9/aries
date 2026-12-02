// Instructions written as they read:
// an automation's prompt is Markdown, edited in place as Notion's pages
// are. A heading is a heading while it is typed (`## ` at a line's start
// makes one, `- ` a list, a backtick pair a piece of code), and the marks
// that make them step aside once the caret leaves their line: there is no
// other view of it to switch to. What is kept is still the Markdown typed,
// letter for letter: nothing an agent reads is changed by having been
// opened here.

import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { EditorState, type Range } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder as placeholderText,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

/** How each kind of text looks: a heading larger and heavier, code in the code font on a tinted ground. */
const look = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '22px', lineHeight: '32px', fontWeight: '600' },
  { tag: tags.heading2, fontSize: '18px', lineHeight: '28px', fontWeight: '600' },
  { tag: tags.heading3, fontSize: '16px', lineHeight: '26px', fontWeight: '600' },
  { tag: [tags.heading4, tags.heading5, tags.heading6], fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: 'var(--primary)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--muted-foreground)' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)', fontSize: '12px' },
  { tag: [tags.processingInstruction, tags.contentSeparator], color: 'var(--muted-foreground)' },
  { tag: tags.quote, color: 'var(--muted-foreground)' },
])

const theme = EditorView.theme({
  '&': { fontSize: '14px', color: 'var(--foreground)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '24px', overflow: 'auto' },
  '.cm-content': { padding: '12px 16px', caretColor: 'var(--primary)' },
  '.cm-line': { padding: '0' },
  '.cm-cursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '2px' },
  '.cm-placeholder': { color: 'color-mix(in oklab, var(--muted-foreground) 70%, transparent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 30%, transparent) !important',
  },
  '.md-h1': { paddingTop: '14px', paddingBottom: '4px' },
  '.md-h2': { paddingTop: '12px', paddingBottom: '2px' },
  '.md-h3': { paddingTop: '8px' },
  '.md-code-line': {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    lineHeight: '20px',
    backgroundColor: 'var(--muted)',
    paddingLeft: '12px !important',
    paddingRight: '12px !important',
  },
  '.md-code-first': { borderTopLeftRadius: '8px', borderTopRightRadius: '8px', paddingTop: '8px !important' },
  '.md-code-last': { borderBottomLeftRadius: '8px', borderBottomRightRadius: '8px', paddingBottom: '8px !important' },
  '.md-quote': {
    borderLeft: '2px solid var(--border)',
    paddingLeft: '12px !important',
    color: 'var(--muted-foreground)',
  },
  '.md-inline-code': { backgroundColor: 'var(--muted)', borderRadius: '4px', padding: '1px 3px' },
  '.md-bullet': { color: 'var(--muted-foreground)', display: 'inline-block', width: '1.1em' },
  '.md-list-mark': { color: 'var(--muted-foreground)' },
  '.md-rule': { display: 'inline-block', width: '100%', borderTop: '1px solid var(--border)', verticalAlign: 'middle' },
})

class Bullet extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'md-bullet'
    span.textContent = '•'
    return span
  }
  eq(): boolean {
    return true
  }
}

class Rule extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'md-rule'
    return span
  }
  eq(): boolean {
    return true
  }
}

const hide = Decoration.replace({})
const inlineCode = Decoration.mark({ class: 'md-inline-code' })
const listMark = Decoration.mark({ class: 'md-list-mark' })

/** The structure as it reads: marks hidden off the caret's lines, blocks styled as what they are. */
function decorate(view: EditorView): DecorationSet {
  const { state } = view
  // The lines the caret is on show their marks, to be edited; none while the editor is not focused.
  const caretLines = new Set<number>()
  if (view.hasFocus) {
    for (const r of state.selection.ranges) {
      const from = state.doc.lineAt(r.from).number
      const to = state.doc.lineAt(r.to).number
      for (let l = from; l <= to; l++) caretLines.add(l)
    }
  }
  const onCaret = (pos: number) => caretLines.has(state.doc.lineAt(pos).number)
  const ranges: Range<Decoration>[] = []
  const lineClass = (pos: number, cls: string) =>
    ranges.push(Decoration.line({ class: cls }).range(state.doc.lineAt(pos).from))
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name
        const heading = /^ATXHeading([1-6])$/.exec(name)
        if (heading) {
          if (Number(heading[1]) <= 3) lineClass(node.from, `md-h${heading[1]}`)
          return
        }
        if (name === 'HeaderMark') {
          if (onCaret(node.from)) return
          // The `## ` with the space after it.
          const after = state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to
          if (state.doc.lineAt(node.from).text.trimStart().startsWith('#')) ranges.push(hide.range(node.from, after))
          return
        }
        if (name === 'EmphasisMark' || name === 'StrikethroughMark') {
          if (!onCaret(node.from)) ranges.push(hide.range(node.from, node.to))
          return
        }
        if (name === 'InlineCode') {
          ranges.push(inlineCode.range(node.from, node.to))
          return
        }
        if (name === 'CodeMark') {
          const parent = node.node.parent
          if (parent?.name === 'InlineCode' && !onCaret(node.from)) ranges.push(hide.range(node.from, node.to))
          return
        }
        if (name === 'FencedCode' || name === 'CodeBlock') {
          const first = state.doc.lineAt(node.from).number
          const last = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
          for (let l = first; l <= last; l++) {
            const cls = ['md-code-line', l === first && 'md-code-first', l === last && 'md-code-last']
              .filter(Boolean)
              .join(' ')
            ranges.push(Decoration.line({ class: cls }).range(state.doc.line(l).from))
          }
          return
        }
        if (name === 'Blockquote') {
          const first = state.doc.lineAt(node.from).number
          const last = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
          for (let l = first; l <= last; l++)
            ranges.push(Decoration.line({ class: 'md-quote' }).range(state.doc.line(l).from))
          return
        }
        if (name === 'QuoteMark') {
          if (onCaret(node.from)) return
          const after = state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to
          ranges.push(hide.range(node.from, after))
          return
        }
        if (name === 'ListMark') {
          const bullet = node.node.parent?.parent?.name === 'BulletList'
          if (bullet && !onCaret(node.from))
            ranges.push(Decoration.replace({ widget: new Bullet() }).range(node.from, node.to))
          else ranges.push(listMark.range(node.from, node.to))
          return
        }
        if (name === 'HorizontalRule' && !onCaret(node.from)) {
          ranges.push(Decoration.replace({ widget: new Rule() }).range(node.from, node.to))
        }
      },
    })
  }
  return Decoration.set(ranges, true)
}

const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = decorate(view)
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = decorate(update.view)
    }
  },
  { decorations: (v) => v.decorations },
)

/**
 * The editor of `value`, as tall as what is written between `least` and
 * `most` pixels, scrolling past that. `value` is read when it is made (and
 * again when `resetKey` changes); every change after is handed to `onChange`.
 */
export function MarkdownEditor({
  value,
  onChange,
  placeholder,
  least = 180,
  most = 460,
  label,
  resetKey,
  className,
}: {
  value: string
  onChange: (markdown: string) => void
  placeholder?: string
  least?: number
  most?: number
  label?: string
  resetKey?: string
  className?: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const changed = useRef(onChange)
  changed.current = onChange
  // Made again for another automation; the text typed here is its own.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` is read once per `resetKey`.
  useEffect(() => {
    if (!host.current) return
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          markdown(),
          syntaxHighlighting(look),
          livePreview,
          theme,
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', 'aria-label': label ?? '' }),
          ...(placeholder ? [placeholderText(placeholder)] : []),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) changed.current(u.state.doc.toString())
          }),
        ],
      }),
    })
    view.current = v
    return () => {
      v.destroy()
      view.current = null
    }
  }, [resetKey])
  // A change from outside (a template picked): shown, unless it is what is there.
  useEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== value && !v.hasFocus)
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } })
  }, [value])
  return (
    <div
      ref={host}
      className={cn(
        'flex w-full flex-col [&_.cm-editor]:flex-1 [&_.cm-editor]:min-h-[inherit] [&_.cm-editor]:max-h-[inherit]',
        className,
      )}
      style={{ minHeight: least, maxHeight: most }}
      onMouseDown={(e) => {
        // A press below the last line puts the caret at the end, as a page does.
        if (e.target === host.current && view.current) {
          e.preventDefault()
          view.current.focus()
          view.current.dispatch({ selection: { anchor: view.current.state.doc.length } })
        }
      }}
    />
  )
}
