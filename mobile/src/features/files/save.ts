import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { uuid } from '@aries/core/session'
import { scheduleIdle } from '@/lib/idle'
import { notify } from '@/lib/notice'
import { tf } from '@/lib/i18n'
import { fetchBytes, fetchToFile, isActiveTempFile, mimeOf, nameOf } from './api'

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

const activeCopyTemps = new Set<string>()

const isTempActive = (uri: string): boolean => isActiveTempFile(uri) || activeCopyTemps.has(uri)

export async function pruneFileCache(keepUri?: string): Promise<void> {
  await Promise.resolve()
  try {
    const root = filesCacheDir()
    if (!root.exists) return
    const entries: { file: File; parent?: Directory; size: number; mtime: number }[] = []
    let totalBytes = 0
    for (const item of root.list()) {
      if (item instanceof File) {
        if (isTempActive(item.uri)) continue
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
            if (isTempActive(child.uri)) continue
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

let cancelScheduledPrune: (() => void) | null = null

function schedulePruneFileCache(keepUri?: string): void {
  cancelScheduledPrune?.()
  cancelScheduledPrune = scheduleIdle(() => {
    cancelScheduledPrune = null
    void pruneFileCache(keepUri)
  })
}

function cacheTarget(cwd: string, path: string): File {
  const dir = new Directory(filesCacheDir(), hash(`${cwd}\0${path}`))
  if (!dir.exists) dir.create({ intermediates: true })
  return new File(dir, nameOf(path))
}

export async function cacheCopy(cwd: string, path: string, bytes: Uint8Array): Promise<File> {
  const target = cacheTarget(cwd, path)
  const temp = new File(target.parentDirectory, `.${target.name}.tmp-${uuid()}`)
  const tempUri = temp.uri
  activeCopyTemps.add(tempUri)
  let moved = false
  try {
    temp.create()
    await temp.write(bytes)
    await temp.move(target, { overwrite: true })
    moved = true
    schedulePruneFileCache(target.uri)
    return target
  } catch (error) {
    if (!moved) {
      try {
        if (temp.exists) temp.delete()
      } catch {}
    }
    throw error
  } finally {
    activeCopyTemps.delete(tempUri)
  }
}

export async function cacheStreamedFile(
  cwd: string,
  path: string,
  onProgress?: (received: number, size?: number) => void,
  by?: string,
  signal?: AbortSignal,
): Promise<File> {
  const target = cacheTarget(cwd, path)
  await fetchToFile(cwd, path, target, onProgress, by, signal)
  schedulePruneFileCache(target.uri)
  return target
}

export async function download(cwd: string, path: string, by?: string): Promise<File | null> {
  if (Platform.OS === 'android') return downloadToPicked(cwd, path, by)
  const name = nameOf(path)
  notify(tf('Downloading “{}”…', name))
  try {
    const file = freeName(Paths.document, name)
    await fetchToFile(cwd, path, file, undefined, by)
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
    const file = kept ?? (await cacheStreamedFile(cwd, path, undefined, by))
    if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available')
    await Sharing.shareAsync(file.uri, { mimeType: mimeOf(path), dialogTitle: name })
  } catch (error) {
    notify(tf('Could not share “{}”: {}', name, (error as Error).message), 'error')
  }
}
