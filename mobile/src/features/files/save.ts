// A workspace's file on the phone: saved into the app's documents (the Files
// app shows them as "Aries"), or handed to the share sheet; and a copy in
// the cache, which the previews draw from.

import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { notify } from '@/lib/notice'
import { tf } from '@/lib/i18n'
import { fetchBytes, mimeOf, nameOf } from './api'

/** A name not taken in `dir`: `a.pdf`, `a 2.pdf`, `a 3.pdf`… */
function freeName(dir: Directory, name: string): File {
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  let file = new File(dir, name)
  for (let n = 2; file.exists; n++) file = new File(dir, `${stem} ${n}${ext}`)
  return file
}

/** A small hash of `s`, for a folder of its own per path. */
function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(16)
}

/** Maximum preview files kept in `aries-files` cache before oldest entries are evicted. */
export const MAX_FILE_CACHE_COUNT = 50
/** Maximum total bytes kept in `aries-files` cache (150 MB) before oldest entries are evicted. */
export const MAX_FILE_CACHE_BYTES = 150 * 1024 * 1024

export const filesCacheDir = () => new Directory(Paths.cache, 'aries-files')

/** Deletes the cached preview files directory (Settings › Storage › Clear). */
export function clearFileCache(): void {
  try {
    const d = filesCacheDir()
    if (d.exists) d.delete()
  } catch {}
}

/** Evicts oldest cached preview files when `aries-files` exceeds file-count or byte caps. */
export function pruneFileCache(keepUri?: string): void {
  try {
    const root = filesCacheDir()
    if (!root.exists) return
    const entries: { file: File; parent?: Directory; size: number; mtime: number }[] = []
    let totalBytes = 0
    for (const item of root.list()) {
      if (item instanceof File) {
        const size = item.size ?? 0
        totalBytes += size
        entries.push({ file: item, size, mtime: item.lastModified ?? item.modificationTime ?? 0 })
      } else if (item instanceof Directory) {
        const children = item.list()
        if (children.length === 0) {
          try {
            item.delete()
          } catch {}
          continue
        }
        for (const child of children) {
          if (child instanceof File) {
            const size = child.size ?? 0
            totalBytes += size
            entries.push({
              file: child,
              parent: item,
              size,
              mtime: child.lastModified ?? child.modificationTime ?? 0,
            })
          }
        }
      }
    }
    if (entries.length <= MAX_FILE_CACHE_COUNT && totalBytes <= MAX_FILE_CACHE_BYTES) return
    entries.sort((a, b) => a.mtime - b.mtime)
    let remaining = entries.length
    for (const entry of entries) {
      if (remaining <= MAX_FILE_CACHE_COUNT && totalBytes <= MAX_FILE_CACHE_BYTES) break
      if (keepUri && entry.file.uri === keepUri) continue
      try {
        entry.file.delete()
        remaining -= 1
        totalBytes -= entry.size
        if (entry.parent && entry.parent.exists && entry.parent.list().length === 0) {
          entry.parent.delete()
        }
      } catch {}
    }
  } catch {}
}

/** `bytes` as a file named as `path` in the cache (a folder per workspace and path, so two files of one name do not meet). */
export async function cacheCopy(cwd: string, path: string, bytes: Uint8Array): Promise<File> {
  const dir = new Directory(filesCacheDir(), hash(`${cwd}\0${path}`))
  if (!dir.exists) dir.create({ intermediates: true })
  const file = new File(dir, nameOf(path))
  if (file.exists) file.delete()
  file.create()
  await file.write(bytes)
  pruneFileCache(file.uri)
  return file
}

/** Fetches `path` and keeps it in the app's documents; says where it went. */
export async function download(cwd: string, path: string, by?: string): Promise<File | null> {
  if (Platform.OS === 'android') return downloadToPicked(cwd, path, by)
  const name = nameOf(path)
  notify(tf('Downloading “{}”…', name))
  try {
    const bytes = await fetchBytes(cwd, path, undefined, by)
    const file = freeName(Paths.document, name)
    file.create()
    await file.write(bytes)
    notify(tf('Saved “{}” to Files › Aries', file.name))
    return file
  } catch (error) {
    notify(tf('Could not download “{}”: {}', name, (error as Error).message), 'error')
    return null
  }
}

/**
 * Android's Files app does not show an app's own documents, so a file kept there could not be found: on
 * Android it goes to a folder the user picks in the system's picker (Downloads, a drive…). Fetched only
 * once a folder is picked; a picker closed unpicked says nothing.
 */
async function downloadToPicked(cwd: string, path: string, by?: string): Promise<File | null> {
  const name = nameOf(path)
  let dir: Directory
  try {
    dir = await Directory.pickDirectoryAsync()
  } catch (error) {
    if (!/cancel/i.test((error as Error).message ?? ''))
      notify(tf('Could not download “{}”: {}', name, (error as Error).message), 'error')
    return null
  }
  notify(tf('Downloading “{}”…', name))
  try {
    const bytes = await fetchBytes(cwd, path, undefined, by)
    const file = dir.createFile(name, mimeOf(path))
    await file.write(bytes)
    // A picked folder's file is a content URI, its last part no name to show.
    notify(tf('Saved “{}”', name))
    return file
  } catch (error) {
    notify(tf('Could not download “{}”: {}', name, (error as Error).message), 'error')
    return null
  }
}

/** Fetches `path` (or takes the copy already here) and opens the share sheet with it. */
export async function share(cwd: string, path: string, kept?: File, by?: string): Promise<void> {
  const name = nameOf(path)
  try {
    const file = kept ?? (await cacheCopy(cwd, path, await fetchBytes(cwd, path, undefined, by)))
    if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available')
    await Sharing.shareAsync(file.uri, { mimeType: mimeOf(path), dialogTitle: name })
  } catch (error) {
    notify(tf('Could not share “{}”: {}', name, (error as Error).message), 'error')
  }
}
