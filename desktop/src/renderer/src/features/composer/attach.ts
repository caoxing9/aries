// Attachments and their chips, kept in step: a picture or file added to a
// composer (pasted, dropped, picked, put back) gets a chip at its caret; a
// chip deleted takes its attachment out of the message (kept aside, so
// undo brings both back); one the store lets go (sent, failed) takes its
// chip away. Files dropped anywhere in the window attach to the composer
// on screen.

import { create } from 'zustand'
import { relativeTo, UPLOAD_LIMIT } from '@aries/core/conversation'
import { t, tf } from '@/i18n'
import { notify, useApp } from '@/store/app'
import { useHosts } from '../hosts/store'
import { addFiles, type Attachment, useConversation } from '../conversation/store'
import { chipsOf, insertChipsSpec, insertMentionSpec, removeChipsSpec } from './doc'
import { edit, existingSession, stateOf, viewOf } from './editor'

/** What the composer shows over itself: a chip's preview, the drag over the window, dictation. */
interface ComposerUi {
  preview: { key: string; id: string } | null
  dropping: boolean
  dictating: boolean
  /** A dictation stopped, its last words waited for from the service. */
  transcribing: boolean
  /** The composer on screen (where a drop or ⌘L goes). */
  shown: string | null
  /** Its project's folder: a folder dropped inside it is named relative to it. */
  shownCwd: string | null
}

export const useComposerUi = create<ComposerUi>(() => ({
  preview: null,
  dropping: false,
  dictating: false,
  transcribing: false,
  shown: null,
  shownCwd: null,
}))

/** Every attachment made in this run, by id: a chip undone back finds its attachment here. */
const kept = new Map<string, Attachment>()

const isChipped = (a: Attachment): boolean => !(a.kind === 'file' && a.context)

/** The store's attachments of composer `key` as its chips say: in their order, those deleted taken out. */
export function syncFromDoc(key: string): void {
  const state = stateOf(key)
  if (!state) return
  const ids = [...new Set(chipsOf(state).flatMap((c) => (c.data.kind === 'attachment' ? [c.data.id] : [])))]
  const now = useConversation.getState().attachments[key] ?? []
  now.forEach((a) => kept.set(a.id, a))
  const byId = new Map(now.map((a) => [a.id, a]))
  const next = [
    ...now.filter((a) => !isChipped(a)),
    ...ids.flatMap((id) => {
      const a = byId.get(id) ?? kept.get(id)
      return a ? [a] : []
    }),
  ]
  if (next.length === now.length && next.every((a, i) => a === now[i])) return
  useConversation.setState((s) => ({ attachments: { ...s.attachments, [key]: next } }))
}

// The store's changes, as chips.
useConversation.subscribe((s, prev) => {
  if (s.attachments === prev.attachments) return
  for (const key of new Set([...Object.keys(s.attachments), ...Object.keys(prev.attachments)])) {
    const next = s.attachments[key] ?? []
    const before = prev.attachments[key] ?? []
    if (next === before) continue
    next.forEach((a) => kept.set(a.id, a))
    const state = stateOf(key) ?? existingSession(key)
    const inDoc = new Set(state ? chipsOf(state).flatMap((c) => (c.data.kind === 'attachment' ? [c.data.id] : [])) : [])
    const had = new Set(before.map((a) => a.id))
    const added = next.filter((a) => isChipped(a) && !had.has(a.id) && !inDoc.has(a.id))
    const nowIds = new Set(next.map((a) => a.id))
    const gone = [...had].filter((id) => !nowIds.has(id) && inDoc.has(id))
    if (gone.length) edit(key, (st) => removeChipsSpec(st, (id) => gone.includes(id)))
    if (added.length) {
      edit(
        key,
        (st) =>
          insertChipsSpec(
            st,
            added.map((a) => ({ kind: 'attachment' as const, id: a.id, type: a.kind, name: a.name, mime: a.mime })),
          ),
        useApp.getState().drafts[key] ?? '',
      )
      viewOf(key)?.focus()
    }
  }
})

/**
 * Pictures and files from the computer into composer `key`, at its caret. One
 * too large to upload is named by its path instead, when the service runs on
 * this Mac and so can read it there.
 */
export function attachFiles(key: string, files: File[]): void {
  const sent: File[] = []
  for (const file of files) {
    const path = file.size > UPLOAD_LIMIT && onThisMac() ? window.aries?.pathForFile?.(file) : ''
    if (path) insertPath(key, path, cwdOf(key), false)
    else sent.push(file)
  }
  if (sent.length) void addFiles(key, sent)
}

/** The folder of composer `key`'s project, when it is the one on screen. */
const cwdOf = (key: string): string | null => {
  const { shown, shownCwd } = useComposerUi.getState()
  return shown === key ? shownCwd : null
}

/** Whether the service in use runs on this Mac (a folder's path means something to it). */
export function onThisMac(): boolean {
  const via = useHosts.getState().state?.via
  return via === null || via === undefined || via === 'local'
}

/** `path` (a folder when `dir`) named in composer `key` at its caret, as an `@` mention (relative to `cwd` when inside it). */
export function insertPath(key: string, path: string, cwd: string | null, dir: boolean): void {
  const full = path.replace(/\/+$/, '') || '/'
  const rel = cwd ? relativeTo(full, cwd) : full
  const shown = rel === '.' ? full : rel
  edit(key, (st) => {
    const sel = st.selection.main
    return insertMentionSpec(sel.from, sel.to, shown, dir)
  })
  viewOf(key)?.focus()
}

/** Text typed into composer `key` at its caret. */
export function insertText(key: string, text: string): void {
  edit(key, (st) => {
    const sel = st.selection.main
    return {
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length },
      scrollIntoView: true,
    }
  })
}

// ---------------------------------------------------------------------------
// Files dropped on the window

const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files')

let installed = false

/**
 * Files let go anywhere in the window attach to the composer on screen; a
 * folder is named as an `@` mention. Heard in the capture phase, before the
 * composer's editor (which would otherwise take a drop on its text and
 * prevent the default, leaving it unattached).
 */
export function installWindowDrop(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  let depth = 0
  const set = (dropping: boolean) =>
    useComposerUi.getState().dropping !== dropping && useComposerUi.setState({ dropping })
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return
    depth += 1
    set(true)
  })
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return
    depth = Math.max(0, depth - 1)
    if (depth === 0) set(false)
  })
  window.addEventListener(
    'dragover',
    (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    },
    true,
  )
  window.addEventListener(
    'drop',
    (e) => {
      depth = 0
      set(false)
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      dropFiles(e)
    },
    true,
  )
}

function dropFiles(e: DragEvent): void {
  const { shown: key, shownCwd } = useComposerUi.getState()
  if (!key) {
    notify(t('Open a conversation to attach files to'))
    return
  }
  const items = Array.from(e.dataTransfer?.items ?? [])
  const files: File[] = []
  Array.from(e.dataTransfer?.files ?? []).forEach((file, i) => {
    const entry = items[i]?.webkitGetAsEntry?.()
    if (entry?.isDirectory) {
      const path = window.aries.pathForFile?.(file)
      if (!path) return
      if (onThisMac()) insertPath(key, path, shownCwd, true)
      else notify(t('A folder on this computer cannot be sent to the other one'))
      return
    }
    files.push(file)
  })
  attachFiles(key, files)
}

/** A file too large or unreadable, said. */
export const tooLarge = (name: string): void => notify(tf('“{}” is too large to attach', name), 'error')
