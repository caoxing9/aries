import { Directory, File, Paths } from 'expo-file-system'

export const MAX_CHIP_THUMBS = 32

export const chipThumbsDir = () => new Directory(Paths.cache, 'chip-thumbs')

const written = new Map<string, string>()
const writing = new Map<string, Promise<string | undefined>>()
let legacyCleaned = false
let generation = 0

function deleteThumbSafe(file: File | null): void {
  if (!file) return
  try {
    if (file.exists !== false) file.delete()
  } catch {}
}

function evictWritten(): void {
  while (written.size > MAX_CHIP_THUMBS) {
    const oldest = written.entries().next().value
    if (!oldest) break
    written.delete(oldest[0])
    try {
      const f = new File(oldest[1])
      if (f.exists) f.delete()
    } catch {}
  }
}

export function cleanLegacyChipFiles(): void {
  if (legacyCleaned) return
  legacyCleaned = true
  try {
    if (!Paths.cache.exists) return
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && entry.name.startsWith('chip-')) {
        try {
          entry.delete()
        } catch {}
      }
    }
  } catch {}
}

export function getCachedChipThumb(id: string): string | undefined {
  const hit = written.get(id)
  if (!hit) return undefined
  written.delete(id)
  written.set(id, hit)
  return hit
}

export function writeChipThumb(id: string, mime: string, data: string): Promise<string | undefined> {
  const hit = getCachedChipThumb(id)
  if (hit) return Promise.resolve(hit)
  const inflight = writing.get(id)
  if (inflight) return inflight
  const gen = generation
  const task: Promise<string | undefined> = (async (): Promise<string | undefined> => {
    let created: File | null = null
    try {
      cleanLegacyChipFiles()
      const dir = chipThumbsDir()
      if (!dir.exists) dir.create({ intermediates: true })
      const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
      const file = new File(dir, `chip-${id}.${ext}`)
      if (!file.exists) {
        created = file
        await file.write(data, { encoding: 'base64' })
      }
      if (gen !== generation) {
        deleteThumbSafe(created)
        return undefined
      }
      written.delete(id)
      written.set(id, file.uri)
      evictWritten()
      return file.uri
    } catch {
      deleteThumbSafe(created)
      return undefined
    }
  })().finally(() => {
    if (writing.get(id) === task) writing.delete(id)
  })
  writing.set(id, task)
  return task
}

export function clearChipThumbs(): void {
  generation += 1
  written.clear()
  writing.clear()
  try {
    const d = chipThumbsDir()
    if (d.exists) d.delete()
  } catch {}
  legacyCleaned = false
  cleanLegacyChipFiles()
  legacyCleaned = false
}
