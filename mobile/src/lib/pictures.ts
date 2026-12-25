import { Directory, File, Paths } from 'expo-file-system'
import { create } from 'zustand'

export const MAX_SENT_PICTURES = 60
export const MAX_SENT_PICTURE_BYTES = 50 * 1024 * 1024

export const picturesDir = () => new Directory(Paths.document, 'sent-pictures')

export const usePictures = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))

let clearSeq = 0
const inFlightWrites = new Map<string, number>()
let scanChain: Promise<void> = Promise.resolve()

const PICTURE_NAME_RE = /^(.+)-(\d+)\.[a-z0-9]+$/i

function parsePictureName(name: string): { id: string; index: number } | null {
  const match = PICTURE_NAME_RE.exec(name)
  if (!match) return null
  return { id: match[1], index: Number(match[2]) }
}

function deletePictureFiles(files: readonly File[]): void {
  for (const file of files) {
    try {
      if (file.exists !== false) file.delete()
    } catch {}
  }
}

interface PictureEntry {
  file: File
  index: number
  size: number
  mtime: number
}

interface PictureGroup {
  id: string
  entries: PictureEntry[]
  bytes: number
  mtime: number
}

function collectAndPrune(dir: Directory, keepMessageId?: string): Record<string, string[]> {
  const groupsById = new Map<string, PictureGroup>()
  let totalFiles = 0
  let totalBytes = 0
  for (const entry of dir.list()) {
    if (!(entry instanceof File)) continue
    const parsed = parsePictureName(entry.name)
    if (!parsed || inFlightWrites.has(parsed.id)) continue
    const size = entry.size ?? 0
    const mtime = entry.lastModified ?? entry.modificationTime ?? 0
    totalFiles += 1
    totalBytes += size
    let group = groupsById.get(parsed.id)
    if (!group) {
      group = { id: parsed.id, entries: [], bytes: 0, mtime }
      groupsById.set(parsed.id, group)
    }
    group.entries.push({ file: entry, index: parsed.index, size, mtime })
    group.bytes += size
    if (mtime > group.mtime) group.mtime = mtime
  }

  const evictedGroups = new Set<string>()
  if (totalFiles > MAX_SENT_PICTURES || totalBytes > MAX_SENT_PICTURE_BYTES) {
    const groups = [...groupsById.values()].sort((a, b) => a.mtime - b.mtime || a.id.localeCompare(b.id))
    for (const group of groups) {
      if (totalFiles <= MAX_SENT_PICTURES && totalBytes <= MAX_SENT_PICTURE_BYTES) break
      if (keepMessageId && group.id === keepMessageId) continue
      evictedGroups.add(group.id)
      for (const entry of group.entries) {
        try {
          entry.file.delete()
          totalFiles -= 1
          totalBytes = Math.max(0, totalBytes - entry.size)
        } catch {}
      }
    }
  }

  const byMessage: Record<string, string[]> = {}
  for (const group of groupsById.values()) {
    if (evictedGroups.has(group.id)) continue
    group.entries.sort((a, b) => a.index - b.index)
    byMessage[group.id] = group.entries.map((entry) => entry.file.uri)
  }
  return byMessage
}

function enqueueScan(task: () => void): Promise<void> {
  const next = scanChain.then(() => {
    task()
  })
  scanChain = next.catch(() => {})
  return next
}

export function loadPictures(): Promise<void> {
  const seq = clearSeq
  return enqueueScan(() => {
    if (seq !== clearSeq) return
    try {
      const dir = picturesDir()
      if (!dir.exists) return
      const byMessage = collectAndPrune(dir)
      if (seq !== clearSeq) return
      usePictures.setState((s) => {
        const next: Record<string, string[]> = { ...byMessage }
        for (const id of inFlightWrites.keys()) {
          if (s.byMessage[id]) next[id] = s.byMessage[id]
        }
        return { byMessage: next }
      })
    } catch {}
  })
}

export function prunePictures(keepMessageId?: string): Promise<void> {
  const seq = clearSeq
  return enqueueScan(() => {
    if (seq !== clearSeq) return
    try {
      const dir = picturesDir()
      if (!dir.exists) return
      const entries = dir.list()
      if (!entries.length) return
      const byMessage = collectAndPrune(dir, keepMessageId)
      if (seq !== clearSeq) return
      usePictures.setState((s) => {
        const next: Record<string, string[]> = { ...byMessage }
        if (keepMessageId && s.byMessage[keepMessageId] && !next[keepMessageId]) {
          next[keepMessageId] = s.byMessage[keepMessageId]
        }
        for (const id of inFlightWrites.keys()) {
          if (s.byMessage[id] && !next[id]) next[id] = s.byMessage[id]
        }
        return { byMessage: next }
      })
    } catch {}
  })
}

export async function keepPictures(messageId: string, images: { mime: string; data: string }[]): Promise<void> {
  if (!images.length) return
  const seq = clearSeq
  inFlightWrites.set(messageId, (inFlightWrites.get(messageId) ?? 0) + 1)
  const createdFiles: File[] = []
  try {
    const dir = picturesDir()
    if (!dir.exists) dir.create({ intermediates: true })
    const writes = images.map((img, i) => {
      const ext = img.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
      const file = new File(dir, `${messageId}-${i}.${ext}`)
      createdFiles.push(file)
      return file.write(img.data, { encoding: 'base64' }).then(() => file.uri)
    })
    const results = await Promise.allSettled(writes)
    const failed = results.some((r) => r.status === 'rejected')
    if (failed || seq !== clearSeq) {
      deletePictureFiles(createdFiles)
      return
    }
    const uris = results.map((r) => (r as PromiseFulfilledResult<string>).value)
    usePictures.setState((s) => ({ byMessage: { ...s.byMessage, [messageId]: uris } }))
  } catch {
    deletePictureFiles(createdFiles)
    return
  } finally {
    const left = (inFlightWrites.get(messageId) ?? 1) - 1
    if (left <= 0) inFlightWrites.delete(messageId)
    else inFlightWrites.set(messageId, left)
  }
  if (seq === clearSeq) void prunePictures(messageId)
}

export function clearPictures(): void {
  clearSeq += 1
  try {
    const dir = picturesDir()
    if (dir.exists) dir.delete()
  } catch {}
  usePictures.setState({ byMessage: {} })
}
