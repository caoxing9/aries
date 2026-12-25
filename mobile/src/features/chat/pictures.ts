import { Directory, File, Paths } from 'expo-file-system'
import { useEffect } from 'react'
import { create } from 'zustand'
import { session } from '@/lib/app'
import { usePictures } from '@/lib/pictures'
import { onSessionBind } from './store'

export const MAX_FETCHED_PICTURES = 40
export const MAX_FETCHED_BYTES = 100 * 1024 * 1024

export const fetchedPicturesDir = () => new Directory(Paths.cache, 'fetched-pictures')

const DATA_URI_RE = /^data:([^;]+);base64,(.+)$/

const useFetched = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))
const fetchedOrder = new Map<string, number>()
const pinnedCounts = new Map<string, number>()
const asking = new Set<string>()
let fetchedBytes = 0
let generation = 0
let cleanedDir = false

function safeKey(messageId: string): string {
  return messageId.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function touchFetched(messageId: string, bytes?: number): void {
  const prev = fetchedOrder.get(messageId)
  if (prev !== undefined) {
    fetchedOrder.delete(messageId)
    fetchedBytes -= prev
  }
  const size = bytes ?? prev ?? 0
  fetchedOrder.set(messageId, size)
  fetchedBytes += size
}

function deleteFiles(uris: readonly string[] | undefined): void {
  if (!uris) return
  for (const uri of uris) {
    if (uri.startsWith('data:')) continue
    try {
      const f = new File(uri)
      if (f.exists) f.delete()
    } catch {}
  }
}

function evictUnpinned(keepId?: string): void {
  if (fetchedOrder.size <= MAX_FETCHED_PICTURES && (fetchedBytes <= MAX_FETCHED_BYTES || fetchedOrder.size <= 1)) {
    return
  }
  const evictedUris: string[][] = []
  useFetched.setState((st) => {
    let byMessage: Record<string, string[]> | null = null
    for (const [oldId, oldSize] of [...fetchedOrder]) {
      if (fetchedOrder.size <= MAX_FETCHED_PICTURES && (fetchedBytes <= MAX_FETCHED_BYTES || fetchedOrder.size <= 1)) {
        break
      }
      if (oldId === keepId || (pinnedCounts.get(oldId) ?? 0) > 0) continue
      fetchedOrder.delete(oldId)
      fetchedBytes = Math.max(0, fetchedBytes - oldSize)
      if (st.byMessage[oldId]) {
        if (!byMessage) byMessage = { ...st.byMessage }
        evictedUris.push(byMessage[oldId])
        delete byMessage[oldId]
      }
    }
    return byMessage ? { byMessage } : st
  })
  for (const uris of evictedUris) deleteFiles(uris)
}

export function pinFetchedPicture(messageId: string): () => void {
  pinnedCounts.set(messageId, (pinnedCounts.get(messageId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (pinnedCounts.get(messageId) ?? 0) - 1
    if (next <= 0) pinnedCounts.delete(messageId)
    else pinnedCounts.set(messageId, next)
    evictUnpinned()
  }
}

export function recordFetchedPictures(messageId: string, list: string[], byteSize = 0): void {
  touchFetched(messageId, byteSize)
  const evictedUris: string[][] = []
  useFetched.setState((st) => {
    const byMessage = { ...st.byMessage, [messageId]: list }
    for (const [oldId, oldSize] of [...fetchedOrder]) {
      if (fetchedOrder.size <= MAX_FETCHED_PICTURES && (fetchedBytes <= MAX_FETCHED_BYTES || fetchedOrder.size <= 1)) {
        break
      }
      if (oldId === messageId || (pinnedCounts.get(oldId) ?? 0) > 0) continue
      fetchedOrder.delete(oldId)
      fetchedBytes = Math.max(0, fetchedBytes - oldSize)
      if (byMessage[oldId]) evictedUris.push(byMessage[oldId])
      delete byMessage[oldId]
    }
    return { byMessage }
  })
  for (const uris of evictedUris) deleteFiles(uris)
}

export async function persistFetchedPictures(
  messageId: string,
  rawList: readonly string[],
): Promise<{ uris: string[]; bytes: number }> {
  if (!rawList.length) return { uris: [], bytes: 0 }
  const dir = fetchedPicturesDir()
  try {
    if (!cleanedDir) {
      cleanedDir = true
      if (dir.exists) dir.delete()
    }
    if (!dir.exists) dir.create({ intermediates: true })
  } catch {
    return { uris: [...rawList], bytes: 0 }
  }
  const safe = safeKey(messageId)
  let totalBytes = 0
  const uris = await Promise.all(
    rawList.map(async (uri, i) => {
      const match = DATA_URI_RE.exec(uri)
      if (!match) return uri
      const [, mime, base64] = match
      const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
      const approxBytes = Math.floor((base64.length * 3) / 4)
      try {
        const file = new File(dir, `${safe}-${i}.${ext}`)
        await file.write(base64, { encoding: 'base64' })
        totalBytes += file.size || approxBytes
        return file.uri
      } catch {
        return uri
      }
    }),
  )
  return { uris, bytes: totalBytes }
}

export function clearFetchedPictures(): void {
  generation += 1
  cleanedDir = true
  fetchedOrder.clear()
  fetchedBytes = 0
  asking.clear()
  try {
    const dir = fetchedPicturesDir()
    if (dir.exists) dir.delete()
  } catch {}
  useFetched.setState({ byMessage: {} })
}

export function getFetchedPictures(messageId: string): string[] | undefined {
  const hit = useFetched.getState().byMessage[messageId]
  if (hit !== undefined) touchFetched(messageId)
  return hit
}

onSessionBind(clearFetchedPictures)

export function useMessagePictures(agentId: string, messageId: string | undefined, named: number): string[] {
  const kept = usePictures((s) => (messageId ? s.byMessage[messageId] : undefined))
  const fetched = useFetched((s) => (messageId ? s.byMessage[messageId] : undefined))
  useEffect(() => {
    if (!messageId || named === 0) return
    return pinFetchedPicture(messageId)
  }, [messageId, named])
  useEffect(() => {
    if (fetched && messageId) {
      touchFetched(messageId)
      return
    }
    if (kept || fetched || !messageId || named === 0 || asking.has(messageId)) return
    const s = session()
    if (!s) return
    const gen = generation
    asking.add(messageId)
    void s
      .messagePictures(agentId, messageId)
      .then(async (list) => {
        if (gen !== generation) return
        const { uris, bytes } = await persistFetchedPictures(messageId, list)
        if (gen === generation) recordFetchedPictures(messageId, uris, bytes)
        else deleteFiles(uris)
      })
      .catch(() => {})
      .finally(() => {
        if (gen === generation) asking.delete(messageId)
      })
  }, [kept, fetched, agentId, messageId, named])
  return kept ?? fetched ?? NONE
}

const NONE: string[] = []
