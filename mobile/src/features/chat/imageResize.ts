import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'

export const MAX_IMAGE_EDGE = 2048
export const IMAGE_COMPRESS = 0.8

export function resizeTarget(
  width: number | undefined | null,
  height: number | undefined | null,
  maxEdge = MAX_IMAGE_EDGE,
): { width: number } | { height: number } | null {
  if (!width || !height || width <= 0 || height <= 0) return null
  if (width <= maxEdge && height <= maxEdge) return null
  return width >= height ? { width: maxEdge } : { height: maxEdge }
}

export function jpegFileName(name: string): string {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (ext === 'jpg' || ext === 'jpeg') return name
  const stem = dot > 0 ? name.slice(0, dot) : name
  return `${stem || 'image'}.jpg`
}

function releaseSafe(obj: { release?: () => void } | null | undefined): void {
  try {
    obj?.release?.()
  } catch {}
}

async function renderImage(uri: string, target: { width: number } | { height: number } | null) {
  const ctx = ImageManipulator.manipulate(uri)
  let active = ctx
  try {
    if (target) active = ctx.resize(target)
    return await active.renderAsync()
  } finally {
    if (active !== ctx) releaseSafe(active)
    releaseSafe(ctx)
  }
}

export async function prepareImageAttachment(input: {
  uri: string
  width?: number | null
  height?: number | null
  name: string
}): Promise<{ name: string; mime: string; data: string; uri: string }> {
  const knownTarget = resizeTarget(input.width, input.height)
  let rendered: Awaited<ReturnType<typeof renderImage>> | null = await renderImage(input.uri, knownTarget)
  try {
    if (!knownTarget) {
      const measuredTarget = resizeTarget(rendered.width, rendered.height)
      if (measuredTarget) {
        releaseSafe(rendered)
        rendered = null
        rendered = await renderImage(input.uri, measuredTarget)
      }
    }
    const saved = await rendered.saveAsync({
      format: SaveFormat.JPEG,
      compress: IMAGE_COMPRESS,
      base64: true,
    })
    if (!saved.base64) throw new Error('Could not read the photo')
    return {
      name: jpegFileName(input.name),
      mime: 'image/jpeg',
      data: saved.base64,
      uri: saved.uri,
    }
  } finally {
    releaseSafe(rendered)
  }
}
