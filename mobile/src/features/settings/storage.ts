// What this phone keeps on disk that Settings › Storage can forget: its
// offline copies of the computers' lists and conversations (shown before a
// computer answers, `lib/cache.ts`), and the pictures of the messages sent
// from it (`lib/pictures.ts`).

import { Directory, File, Paths } from 'expo-file-system'
import { clearCache as forgetCache } from '@/lib/cache'
import { clearPictures, picturesDir } from '@/lib/pictures'

export interface Kept {
  /** How many things (computers' copies, pictures). */
  count: number
  bytes: number
}

/** The files in `dir` and their size; `null` when it cannot be read. */
function usageOf(dir: Directory): Kept | null {
  try {
    if (!dir.exists) return { count: 0, bytes: 0 }
    let count = 0
    let bytes = 0
    for (const entry of dir.list()) {
      if (entry instanceof File) {
        count += 1
        bytes += entry.size ?? 0
      }
    }
    return { count, bytes }
  } catch {
    return null
  }
}

/** The offline copies kept. */
export async function cacheUsage(): Promise<Kept | null> {
  return usageOf(new Directory(Paths.cache, 'sophon'))
}

/** Forgets the offline copies of every computer's lists and conversations. */
export async function clearCache(): Promise<void> {
  forgetCache()
}

/** The pictures of sent messages kept. */
export async function sentPicturesUsage(): Promise<Kept | null> {
  return usageOf(picturesDir())
}

/** Forgets the pictures of the messages sent from this phone. */
export async function clearSentPictures(): Promise<void> {
  clearPictures()
}
