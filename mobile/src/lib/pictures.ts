// The pictures of messages sent from this phone, kept on it: the service
// keeps a message's words alone, so its bubble shows them from here.
// Kept by message id, a small copy each, in the app's documents.

import { Directory, File, Paths } from 'expo-file-system'
import { create } from 'zustand'

export const picturesDir = () => new Directory(Paths.document, 'sent-pictures')

/** By message id: its pictures' files, as `file://` URIs. */
export const usePictures = create<{ byMessage: Record<string, string[]> }>(() => ({ byMessage: {} }))

/** Reads what is kept (at launch). */
export function loadPictures(): void {
  try {
    const dir = picturesDir()
    if (!dir.exists) return
    const byMessage: Record<string, string[]> = {}
    for (const entry of dir.list()) {
      if (!(entry instanceof File)) continue
      const id = entry.name.replace(/-\d+\.[a-z]+$/, '')
      ;(byMessage[id] ??= []).push(entry.uri)
    }
    for (const list of Object.values(byMessage)) list.sort()
    usePictures.setState({ byMessage })
  } catch {}
}

let clearSeq = 0

/** Keeps the pictures (base64) sent with message `messageId`, publishing URIs only after disk writes succeed. */
export async function keepPictures(messageId: string, images: { mime: string; data: string }[]): Promise<void> {
  if (!images.length) return
  const seq = clearSeq
  try {
    const dir = picturesDir()
    if (!dir.exists) dir.create({ intermediates: true })
    const uris = await Promise.all(
      images.map(async (img, i) => {
        const ext = img.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
        const file = new File(dir, `${messageId}-${i}.${ext}`)
        await file.write(img.data, { encoding: 'base64' })
        return file.uri
      }),
    )
    if (seq !== clearSeq) return
    usePictures.setState((s) => ({ byMessage: { ...s.byMessage, [messageId]: uris } }))
  } catch {}
}

export function clearPictures(): void {
  clearSeq += 1
  try {
    const dir = picturesDir()
    if (dir.exists) dir.delete()
  } catch {}
  usePictures.setState({ byMessage: {} })
}
