import { create } from 'zustand'
import { relativeTo, UPLOAD_LIMIT } from '@aries/core/conversation'
import { t } from '@/i18n'
import { notify, useApp } from '@/store/app'
import { useHosts } from '../hosts/store'
import { addFiles, type Attachment, useConversation } from '../conversation/store'
import { chipsOf, insertChipsSpec, insertMentionSpec, removeChipsSpec } from './doc'
import { edit, existingSession, stateOf, viewOf } from './editor'

interface ComposerUi {
  preview: { key: string; id: string } | null
  dropping: boolean
  dictating: boolean
  transcribing: boolean
  shown: string | null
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

const MAX_KEPT_KEYS = 20
const MAX_KEPT_PER_KEY = 24
const keptByKey = new Map<string, Map<string, Attachment>>()

function rememberAttachment(key: string, attachment: Attachment): void {
  let bucket = keptByKey.get(key)
  if (bucket) {
    keptByKey.delete(key)
  } else {
    bucket = new Map()
  }
  keptByKey.set(key, bucket)
  bucket.delete(attachment.id)
  bucket.set(attachment.id, attachment)
  while (bucket.size > MAX_KEPT_PER_KEY) {
    const oldest = bucket.keys().next().value
    if (oldest === undefined) break
    bucket.delete(oldest)
  }
  while (keptByKey.size > MAX_KEPT_KEYS) {
    const oldestKey = keptByKey.keys().next().value
    if (oldestKey === undefined) break
    keptByKey.delete(oldestKey)
  }
}

export function clearKept(key: string): void {
  keptByKey.delete(key)
}

export function keptCount(key?: string): number {
  if (key !== undefined) return keptByKey.get(key)?.size ?? 0
  let total = 0
  for (const bucket of keptByKey.values()) total += bucket.size
  return total
}

const isChipped = (a: Attachment): boolean => !(a.kind === 'file' && a.context)

const suppressedInsertKeys = new Set<string>()

export function withAttachmentInsertSuppressed(key: string, fn: () => void): void {
  suppressedInsertKeys.add(key)
  try {
    fn()
  } finally {
    suppressedInsertKeys.delete(key)
  }
}

export function syncFromDoc(key: string): void {
  const state = stateOf(key)
  if (!state) return
  const ids = [...new Set(chipsOf(state).flatMap((c) => (c.data.kind === 'attachment' ? [c.data.id] : [])))]
  const now = useConversation.getState().attachments[key] ?? []
  now.forEach((a) => rememberAttachment(key, a))
  const byId = new Map(now.map((a) => [a.id, a]))
  const bucket = keptByKey.get(key)
  const next = [
    ...now.filter((a) => !isChipped(a)),
    ...ids.flatMap((id) => {
      const a = byId.get(id) ?? bucket?.get(id)
      return a ? [a] : []
    }),
  ]
  if (next.length === now.length && next.every((a, i) => a === now[i])) return
  useConversation.setState((s) => ({ attachments: { ...s.attachments, [key]: next } }))
}

useConversation.subscribe((s, prev) => {
  if (s.attachments === prev.attachments) return
  for (const key of new Set([...Object.keys(s.attachments), ...Object.keys(prev.attachments)])) {
    const present = key in s.attachments
    const next = s.attachments[key] ?? []
    const before = prev.attachments[key] ?? []
    if (next === before && present === key in prev.attachments) continue
    if (!present) {
      keptByKey.delete(key)
    } else {
      next.forEach((a) => rememberAttachment(key, a))
    }
    const state = stateOf(key) ?? existingSession(key)
    const inDoc = new Set(state ? chipsOf(state).flatMap((c) => (c.data.kind === 'attachment' ? [c.data.id] : [])) : [])
    const had = new Set(before.map((a) => a.id))
    const added = suppressedInsertKeys.has(key)
      ? []
      : next.filter((a) => isChipped(a) && !had.has(a.id) && !inDoc.has(a.id))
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

useApp.subscribe((s, prev) => {
  if (s.agents === prev.agents) return
  for (const id of Object.keys(prev.agents)) {
    if (!(id in s.agents)) keptByKey.delete(id)
  }
})

export function attachFiles(key: string, files: File[]): void {
  const sent: File[] = []
  for (const file of files) {
    const path = file.size > UPLOAD_LIMIT && onThisMac() ? window.aries?.pathForFile?.(file) : ''
    if (path) insertPath(key, path, cwdOf(key), false)
    else sent.push(file)
  }
  if (sent.length) void addFiles(key, sent)
}

const cwdOf = (key: string): string | null => {
  const { shown, shownCwd } = useComposerUi.getState()
  return shown === key ? shownCwd : null
}

export function onThisMac(): boolean {
  const via = useHosts.getState().state?.via
  return via === null || via === undefined || via === 'local'
}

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

const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files')

let installed = false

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
