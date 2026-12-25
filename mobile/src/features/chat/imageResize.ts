import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'

export const MAX_IMAGE_EDGE = 2560
export const IMAGE_COMPRESS = 0.88

const PNG_URI_RE = /\.png(?:[?#].*)?$/i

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

export function pngFileName(name: string): string {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (ext === 'png') return name
  const stem = dot > 0 ? name.slice(0, dot) : name
  return `${stem || 'image'}.png`
}

export function isPngSource(input: {
  uri: string
  name?: string
  mime?: string | null
  screenshot?: boolean
}): boolean {
  if (input.screenshot) return true
  if (input.mime?.toLowerCase() === 'image/png') return true
  if (input.name && /\.png$/i.test(input.name)) return true
  return PNG_URI_RE.test(input.uri)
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
  mime?: string | null
  screenshot?: boolean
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
    const png = isPngSource(input)
    const saved = await rendered.saveAsync(
      png
        ? { format: SaveFormat.PNG, base64: true }
        : { format: SaveFormat.JPEG, compress: IMAGE_COMPRESS, base64: true },
    )
    if (!saved.base64) throw new Error('Could not read the photo')
    return {
      name: png ? pngFileName(input.name) : jpegFileName(input.name),
      mime: png ? 'image/png' : 'image/jpeg',
      data: saved.base64,
      uri: saved.uri,
    }
  } finally {
    releaseSafe(rendered)
  }
}
