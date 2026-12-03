// A workspace's file on the phone: saved into the app's documents (the Files
// app shows them as "Aries"), or handed to the share sheet; and a copy in
// the cache, which the previews draw from.

import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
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

/** `bytes` as a file named as `path` in the cache (a folder per workspace and path, so two files of one name do not meet). */
export function cacheCopy(cwd: string, path: string, bytes: Uint8Array): File {
  const dir = new Directory(Paths.cache, 'aries-files', hash(`${cwd}\0${path}`))
  if (!dir.exists) dir.create({ intermediates: true })
  const file = new File(dir, nameOf(path))
  if (file.exists) file.delete()
  file.create()
  file.writeSync(bytes)
  return file
}

/** Fetches `path` and keeps it in the app's documents; says where it went. */
export async function download(cwd: string, path: string, by?: string): Promise<File | null> {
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

/** Fetches `path` (or takes the copy already here) and opens the share sheet with it. */
export async function share(cwd: string, path: string, kept?: File, by?: string): Promise<void> {
  const name = nameOf(path)
  try {
    const file = kept ?? cacheCopy(cwd, path, await fetchBytes(cwd, path, undefined, by))
    if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available')
    await Sharing.shareAsync(file.uri, { mimeType: mimeOf(path), dialogTitle: name })
  } catch (error) {
    notify(tf('Could not share “{}”: {}', name, (error as Error).message), 'error')
  }
}
