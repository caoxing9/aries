import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  LanguageDescription,
  syntaxHighlighting,
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension, Text } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useEffect, useRef } from 'react'
import './editor.css'
import { registerDraftBinding, useFiles } from './files'

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--text-sm)', color: 'var(--foreground)', backgroundColor: 'var(--background)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: 'var(--leading-relaxed)' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--primary)' },
  '.cm-line': { padding: '0 16px 0 6px' },
  '.cm-gutters': {
    backgroundColor: 'var(--background)',
    color: 'var(--code-gutter)',
    border: 'none',
    paddingLeft: '8px',
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '28px', padding: '0 4px 0 0' },
  '.cm-activeLine': { backgroundColor: 'var(--code-active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--muted-foreground)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--code-selection)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--code-match)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--code-match)', outline: 'none' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--muted)',
    border: 'none',
    color: 'var(--muted-foreground)',
    padding: '0 6px',
    borderRadius: '4px',
  },
  '.cm-foldGutter .cm-gutterElement': { color: 'var(--code-gutter)', padding: '0 2px' },
  '.cm-searchMatch': { backgroundColor: 'var(--code-search)', borderRadius: '2px' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--code-search-current)' },
  '.cm-panels': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--popover)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--foreground)' },
})

const highlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword],
    color: 'var(--code-keyword)',
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: 'var(--code-string)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name), t.standard(t.name)], color: 'var(--code-constant)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: 'var(--code-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.annotation], color: 'var(--code-type)' },
  { tag: [t.tagName, t.heading], color: 'var(--code-tag)', fontWeight: '600' },
  { tag: [t.attributeName, t.propertyName], color: 'var(--code-property)' },
  { tag: [t.link, t.url], color: 'var(--code-string)', textDecoration: 'underline' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.inserted], color: 'var(--code-tag)' },
  { tag: [t.deleted, t.invalid], color: 'var(--code-keyword)' },
  { tag: t.meta, color: 'var(--code-comment)' },
])

interface Kept {
  state?: EditorState
  view?: EditorView
  savedDoc: Text
  version: number
  language: Compartment
  languageLoaded?: string
  unregisterBinding?: () => void
  handlers: {
    current: { onDirtyChange?: (dirty: boolean) => void; onChange?: (text: string) => void; onSave: () => void }
  }
}

const kept = new Map<string, Kept>()

useFiles.subscribe((s) => {
  for (const [key, entry] of kept) {
    if (!s.files[key]) {
      entry.unregisterBinding?.()
      kept.delete(key)
    }
  }
})

async function languageOf(name: string): Promise<Extension | null> {
  const found = LanguageDescription.matchFilename(languages, name)
  if (!found) return null
  try {
    return await found.load()
  } catch {
    return null
  }
}

function extensionsOf(k: Kept): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter({ openText: '▾', closedText: '▸' }),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(highlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion({ activateOnTyping: false }),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => (k.handlers.current.onSave(), true) },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    k.language.of([]),
    theme,
    EditorView.updateListener.of((u) => {
      if (!u.docChanged) return
      const h = k.handlers.current
      if (h.onDirtyChange) h.onDirtyChange(!u.state.doc.eq(k.savedDoc))
      if (h.onChange) h.onChange(u.state.doc.toString())
    }),
  ]
}

export function CodeEditor({
  stateKey,
  version,
  fileName,
  doc,
  onDirtyChange,
  onChange,
  onSave,
}: {
  stateKey: string
  version: number
  fileName: string
  doc: string
  onDirtyChange?: (dirty: boolean) => void
  onChange?: (text: string) => void
  onSave: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const handlers = useRef({ onDirtyChange, onChange, onSave })
  handlers.current = { onDirtyChange, onChange, onSave }

  useEffect(() => {
    if (!host.current) return
    let k = kept.get(stateKey)
    if (!k || k.version !== version || !k.state) {
      k?.unregisterBinding?.()
      const savedText = useFiles.getState().files[stateKey]?.saved ?? doc
      const savedDoc = Text.of(savedText.split(/\r\n|\r|\n/))
      const entry: Kept = { version, language: new Compartment(), savedDoc, handlers }
      entry.state = EditorState.create({ doc, extensions: extensionsOf(entry) })
      if (doc === savedText) entry.savedDoc = entry.state.doc
      entry.unregisterBinding = registerDraftBinding(stateKey, {
        read: () => (entry.view ? entry.view.state.doc.toString() : (entry.state?.doc.toString() ?? doc)),
        onSaved: (content) => {
          const curDoc = entry.view ? entry.view.state.doc : entry.state?.doc
          if (curDoc && curDoc.length === content.length && curDoc.toString() === content) {
            entry.savedDoc = curDoc
            return false
          }
          entry.savedDoc = Text.of(content.split(/\r\n|\r|\n/))
          return curDoc ? !curDoc.eq(entry.savedDoc) : false
        },
      })
      kept.set(stateKey, entry)
      k = entry
    }
    k.handlers = handlers
    const mine = k
    const view = new EditorView({ state: mine.state, parent: host.current })
    mine.view = view
    let alive = true
    if (mine.languageLoaded !== fileName) {
      void languageOf(fileName).then((ext) => {
        if (!alive) return
        mine.languageLoaded = fileName
        if (ext) view.dispatch({ effects: mine.language.reconfigure(ext) })
      })
    }
    view.focus()
    return () => {
      alive = false
      mine.state = view.state
      if (mine.view === view) mine.view = undefined
      view.destroy()
    }
  }, [stateKey, version, fileName])

  return <div ref={host} className="selectable h-full min-h-0 overflow-hidden" />
}
