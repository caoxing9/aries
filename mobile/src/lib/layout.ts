export interface ReservedRegion {
  readonly kind: 'division' | 'occlusion'
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface LayoutMetrics {
  readonly width: number
  readonly height: number
  readonly hasHinge: boolean
  readonly horizontalSizeClass: 'compact' | 'regular'
  readonly verticalBarEdge: 'none' | 'left' | 'right'
  readonly safeArea: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
  readonly reservedRegions: readonly ReservedRegion[]
  readonly bottomBarInset?: number
}

export type DeviceType = 'phone' | 'duo-folded' | 'duo-unfolded' | 'pad'

export function deviceType(isPad: boolean, metrics: LayoutMetrics | null): DeviceType {
  if (isPad) return 'pad'
  if (!metrics?.hasHinge) return 'phone'
  return metrics.horizontalSizeClass === 'regular' ? 'duo-unfolded' : 'duo-folded'
}

export type LayoutMode = 'phone' | 'split' | 'overlay'

export interface Layout {
  readonly mode: LayoutMode
  readonly sidebarWidth: number
  readonly gap: number
  readonly atFold: boolean
  readonly minWidth: number
  readonly maxWidth: number
}

const SIDEBAR_MIN = 280
const SIDEBAR_MAX = 380
const DRAG_MIN = 240
const DRAG_MAX = 420
const OVERLAY_SIDEBAR = 350
const CONTENT_MIN = 320
const PAD_SPLIT_MIN_WIDTH = 680
const SPLIT_MIN_HEIGHT = 400

export const PHONE: Layout = { mode: 'phone', sidebarWidth: 0, gap: 0, atFold: false, minWidth: 0, maxWidth: 0 }

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max)

const fixed = (mode: LayoutMode, width: number, gap = 0, atFold = false): Layout => ({
  mode,
  sidebarWidth: width,
  gap,
  atFold,
  minWidth: width,
  maxWidth: width,
})

export function deriveLayout(input: {
  width: number
  height: number
  isPad: boolean
  metrics: LayoutMetrics | null
  preferredWidth?: number | null
}): Layout {
  const { width, height } = input
  const metrics =
    input.metrics && Math.abs(input.metrics.width - width) <= 0.5 && Math.abs(input.metrics.height - height) <= 0.5
      ? input.metrics
      : input.metrics && { ...input.metrics, reservedRegions: [] }
  const left = metrics?.safeArea.left ?? 0
  const right = metrics?.safeArea.right ?? 0
  const usable = width - left - right
  const type = deviceType(input.isPad, metrics)
  if (height < SPLIT_MIN_HEIGHT || usable < DRAG_MIN + CONTENT_MIN) return PHONE
  if (type === 'pad') {
    if (usable < PAD_SPLIT_MIN_WIDTH) return PHONE
  } else if (type !== 'duo-unfolded') {
    return PHONE
  }
  const fold = metrics?.reservedRegions.find(
    (r) =>
      r.kind === 'division' &&
      r.height >= height / 2 &&
      r.x - left >= DRAG_MIN &&
      width - right - (r.x + r.width) >= CONTENT_MIN,
  )
  if (fold) return fixed('split', fold.x - left, fold.width, true)
  if (type === 'duo-unfolded' && width < height) {
    return fixed('overlay', Math.min(OVERLAY_SIDEBAR, usable - 64))
  }
  const maxWidth = Math.max(DRAG_MIN, Math.min(DRAG_MAX, usable - CONTENT_MIN))
  const chosen = input.preferredWidth ?? clamp(Math.round(usable * 0.32), SIDEBAR_MIN, SIDEBAR_MAX)
  return {
    mode: 'split',
    sidebarWidth: Math.round(clamp(chosen, DRAG_MIN, maxWidth)),
    gap: 0,
    atFold: false,
    minWidth: DRAG_MIN,
    maxWidth,
  }
}

export const READING_MAX_WIDTH = 760

export function readingPadding(width: number, min: number): number {
  return Math.max(min, Math.round((width - READING_MAX_WIDTH) / 2))
}
