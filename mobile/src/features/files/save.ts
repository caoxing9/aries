import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { notify } from '@/lib/notice'
import { tf } from '@/lib/i18n'
import { fetchBytes, mimeOf, nameOf } from './api'

function freeName(dir: Directory, name: string): File {
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  let file = new File(dir, name)
  for (let n = 2; file.exists; n++) file = new File(dir, `${stem} ${n}${ext}`)
  return file
}

function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(16)
}

export const MAX_FILE_CACHE_COUNT = 50
export const MAX_FILE_CACHE_BYTES = 150 * 1024 * 1024

export const filesCacheDir = () => new Directory(Paths.cache, 'aries-files')

export function clearFileCache(): void {
  try {
    const d = filesCacheDir()
    if (d.exists) d.delete()
  } catch {}
}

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
    notify(tf('Saved “{}”', name))
    return file
  } catch (error) {
    notify(tf('Could not download “{}”: {}', name, (error as Error).message), 'error')
    return null
  }
}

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
