// What this phone keeps on disk that Settings › Storage can forget: its
// offline copies of the computers' lists and conversations (shown before a
// computer answers, `lib/cache.ts`), and the pictures of the messages sent
// from it (`lib/pictures.ts`).

import { Directory, File, Paths } from 'expo-file-system'
import { clearFileCache, filesCacheDir } from '@/features/files/save'
import { clearCache as forgetCache } from '@/lib/cache'
import { clearPictures, picturesDir } from '@/lib/pictures'

export interface Kept {
  /** How many things (computers' copies, pictures). */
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

/** The files in `dir` (recursively) and their size; `null` when it cannot be read. */
function usageOf(dir: Directory): Kept | null {
  try {
    if (!dir.exists) return { count: 0, bytes: 0 }
    return walkUsage(dir)
  } catch {
    return null
  }
}

/** The offline copies and cached file previews kept. */
export async function cacheUsage(): Promise<Kept | null> {
  const offline = usageOf(new Directory(Paths.cache, 'aries'))
  const previews = usageOf(filesCacheDir())
  if (!offline && !previews) return null
  return {
    count: (offline?.count ?? 0) + (previews?.count ?? 0),
    bytes: (offline?.bytes ?? 0) + (previews?.bytes ?? 0),
  }
}

/** Forgets the offline copies of every computer's lists, conversations, and cached file previews. */
export async function clearCache(): Promise<void> {
  forgetCache()
  clearFileCache()
}

/** The pictures of sent messages kept. */
export async function sentPicturesUsage(): Promise<Kept | null> {
  return usageOf(picturesDir())
}

/** Forgets the pictures of the messages sent from this phone. */
export async function clearSentPictures(): Promise<void> {
  clearPictures()
}
