// What a pick from the photo library becomes: a picture goes to the agent as
// is (base64); a video, which the agents cannot take in, is uploaded to the
// computer as a file, as one picked in Files is. The library is where a
// phone's videos are: Files does not show them.

import { UPLOAD_LIMIT } from '@aries/core/conversation'

/** What the image picker says of one asset (expo-image-picker's `ImagePickerAsset`, in part). */
export interface PickedAsset {
  type?: string | null
  mimeType?: string | null
  fileName?: string | null
  fileSize?: number | null
  /** The picture's bytes as they are sent, when the picker was asked for them. */
  base64?: string | null
}

export type PickedPlan =
  | { kind: 'image'; name: string; mime: string }
  | { kind: 'video'; name: string; mime: string }
  /** A video over the upload limit: said so before it is read whole into memory. */
  | { kind: 'too-large'; name: string }

const extension = (mime: string, fallback: string) =>
  ({ 'image/jpeg': 'jpg', 'video/quicktime': 'mov' })[mime] ?? mime.split('/')[1] ?? fallback

/** How base64 of each kind of picture begins (its first bytes: the file's signature). */
const SIGNATURES: [string, string][] = [
  ['/9j/', 'image/jpeg'],
  ['iVBORw0KGgo', 'image/png'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
]

/** The kind of picture base64 `data` holds, read from its first bytes; undefined when it is none known. */
export const sniffImage = (data: string) => SIGNATURES.find(([start]) => data.startsWith(start))?.[1]

/** `name` with the extension of `mime`, when its own says another kind. */
function renamed(name: string, mime: string): string {
  const ext = extension(mime, 'jpg')
  const dot = name.lastIndexOf('.')
  const own = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (own === ext || (ext === 'jpg' && own === 'jpeg')) return name
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`
}

/** How asset `asset` is to be attached. */
export function planPicked(asset: PickedAsset): PickedPlan {
  const video = asset.type === 'video' || !!asset.mimeType?.startsWith('video/')
  if (!video) {
    // The picker names the kind of the file in the library, but hands over the
    // bytes re-encoded (a PNG screenshot comes as JPEG): the bytes say what is sent.
    const sent = asset.base64 ? sniffImage(asset.base64) : undefined
    const mime = sent ?? asset.mimeType ?? 'image/jpeg'
    const name = asset.fileName ?? `image.${extension(mime, 'jpg')}`
    return { kind: 'image', name: sent ? renamed(name, sent) : name, mime }
  }
  const mime = asset.mimeType ?? 'video/quicktime'
  const name = asset.fileName ?? `video.${extension(mime, 'mov')}`
  if ((asset.fileSize ?? 0) > UPLOAD_LIMIT) return { kind: 'too-large', name }
  return { kind: 'video', name, mime }
}
