import { Directory, File, Paths } from 'expo-file-system'
import { clearFetchedPictures, fetchedPicturesDir } from '@/features/chat/pictures'
import { clearFileCache, filesCacheDir } from '@/features/files/save'
import { clearCache as forgetCache } from '@/lib/cache'
import { chipThumbsDir, clearChipThumbs } from '@/lib/chipThumbs'
import { clearPictures, picturesDir } from '@/lib/pictures'

export interface Kept {
  count: number
  bytes: number
}

function walkUsage(dir: Directory): Kept {
  let count = 0
  let bytes = 0
  for (const entry of dir.list()) {
    if (entry instanceof File) {
      count += 1
      bytes += entry.size ?? 0
    } else if (entry instanceof Directory) {
      const sub = walkUsage(entry)
      count += sub.count
      bytes += sub.bytes
    }
  }
  return { count, bytes }
}

function usageOf(dir: Directory): Kept | null {
  try {
    if (!dir.exists) return { count: 0, bytes: 0 }
    return walkUsage(dir)
  } catch {
    return null
  }
}

export async function cacheUsage(): Promise<Kept | null> {
  const dirs = [new Directory(Paths.cache, 'aries'), filesCacheDir(), fetchedPicturesDir(), chipThumbsDir()]
  const results = dirs.map(usageOf)
  if (results.every((r) => r === null)) return null
  return {
    count: results.reduce((sum, r) => sum + (r?.count ?? 0), 0),
    bytes: results.reduce((sum, r) => sum + (r?.bytes ?? 0), 0),
  }
}

export async function clearCache(): Promise<void> {
  forgetCache()
  clearFileCache()
  clearFetchedPictures()
  clearChipThumbs()
}

export async function sentPicturesUsage(): Promise<Kept | null> {
  return usageOf(picturesDir())
}

export async function clearSentPictures(): Promise<void> {
  clearPictures()
}
