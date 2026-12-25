import { UPLOAD_LIMIT } from '@aries/core/conversation'

export interface PickedAsset {
  type?: string | null
  mimeType?: string | null
  fileName?: string | null
  fileSize?: number | null
  base64?: string | null
}

export type PickedPlan =
  | { kind: 'image'; name: string; mime: string }
  | { kind: 'video'; name: string; mime: string }
  | { kind: 'too-large'; name: string }

const extension = (mime: string, fallback: string) =>
  ({ 'image/jpeg': 'jpg', 'video/quicktime': 'mov' })[mime] ?? mime.split('/')[1] ?? fallback

const SIGNATURES: [string, string][] = [
  ['/9j/', 'image/jpeg'],
  ['iVBORw0KGgo', 'image/png'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
]

export const sniffImage = (data: string) => SIGNATURES.find(([start]) => data.startsWith(start))?.[1]

function renamed(name: string, mime: string): string {
  const ext = extension(mime, 'jpg')
  const dot = name.lastIndexOf('.')
  const own = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (own === ext || (ext === 'jpg' && own === 'jpeg')) return name
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`
}

export function planPicked(asset: PickedAsset): PickedPlan {
  const video = asset.type === 'video' || !!asset.mimeType?.startsWith('video/')
  if (!video) {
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
