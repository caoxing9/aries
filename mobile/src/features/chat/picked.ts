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
}

export type PickedPlan =
  | { kind: 'image'; name: string; mime: string }
  | { kind: 'video'; name: string; mime: string }
  /** A video over the upload limit: said so before it is read whole into memory. */
  | { kind: 'too-large'; name: string }

const extension = (mime: string, fallback: string) =>
  ({ 'image/jpeg': 'jpg', 'video/quicktime': 'mov' })[mime] ?? mime.split('/')[1] ?? fallback

/** How asset `asset` is to be attached. */
export function planPicked(asset: PickedAsset): PickedPlan {
  const video = asset.type === 'video' || !!asset.mimeType?.startsWith('video/')
  if (!video) {
    const mime = asset.mimeType ?? 'image/jpeg'
    return { kind: 'image', name: asset.fileName ?? `image.${extension(mime, 'jpg')}`, mime }
  }
  const mime = asset.mimeType ?? 'video/quicktime'
  const name = asset.fileName ?? `video.${extension(mime, 'mov')}`
  if ((asset.fileSize ?? 0) > UPLOAD_LIMIT) return { kind: 'too-large', name }
  return { kind: 'video', name, mime }
}
