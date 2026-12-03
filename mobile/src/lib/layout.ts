// The window's shape, and what the app makes of it: one column on a phone,
// the conversations beside the conversation on a wide window (an iPad, an
// unfolded iPhone Duo). Logic only, so it is tested without a device; the
// native side is `modules/aries-layout`. After T3 Code's `layout.ts`.

/** A region UIKit keeps for itself (iOS 27.1+): the fold across a Duo (division), or what covers part of the window. */
export interface ReservedRegion {
  readonly kind: 'division' | 'occlusion'
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The window as `AriesLayoutMetricsView` reports it, in points. */
export interface LayoutMetrics {
  readonly width: number
  readonly height: number
  /** An iPhone Duo; false elsewhere, and on a build without the iOS 27.1 SDK. */
  readonly hasHinge: boolean
  readonly horizontalSizeClass: 'compact' | 'regular'
  /** The side a Duo moves its status (clock, battery) into, unfolded. */
  readonly verticalBarEdge: 'none' | 'left' | 'right'
  readonly safeArea: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
  readonly reservedRegions: readonly ReservedRegion[]
  /** How far above the bottom a Duo floats a bar level with its tab bar. */
  readonly bottomBarInset?: number
}

export type DeviceType = 'phone' | 'duo-folded' | 'duo-unfolded' | 'pad'

/** A Duo reads as a phone until its first metrics; folded it is one, with a narrower window. */
export function deviceType(isPad: boolean, metrics: LayoutMetrics | null): DeviceType {
  if (isPad) return 'pad'
  if (!metrics?.hasHinge) return 'phone'
  return metrics.horizontalSizeClass === 'regular' ? 'duo-unfolded' : 'duo-folded'
}

/**
 * How the window is used. `phone`: the tabs, a conversation pushed over them. `split`: the
 * conversations in a sidebar, what is open beside it. `overlay`: the same sidebar floating over
 * the conversation, opened from its header, as an unfolded Duo held upright has it (too narrow
 * for both side by side, too wide for one phone column).
 */
export type LayoutMode = 'phone' | 'split' | 'overlay'

export interface Layout {
  readonly mode: LayoutMode
  /** The sidebar's width; on a Duo with a fold across it, up to the fold. */
  readonly sidebarWidth: number
  /** The fold's width, kept empty between the sidebar and the content (0 without one). */
  readonly gap: number
  /** The sidebar ends at a fold: it stays (put away, the content would run over the crease). */
  readonly atFold: boolean
  /** How narrow and how wide the sidebar may be dragged; both its width where it cannot be (a fold, floating). */
  readonly minWidth: number
  readonly maxWidth: number
}

// The sidebar's width when none is chosen (T3 Code's), and how far it may be dragged (Lody's).
const SIDEBAR_MIN = 280
const SIDEBAR_MAX = 380
const DRAG_MIN = 240
const DRAG_MAX = 420
const OVERLAY_SIDEBAR = 350
/** The least the conversation beside the sidebar keeps. */
const CONTENT_MIN = 320
/** Below this an iPad window (Slide Over, a third of Split View) is a phone's. */
const PAD_SPLIT_MIN_WIDTH = 680
const SPLIT_MIN_HEIGHT = 400

export const PHONE: Layout = { mode: 'phone', sidebarWidth: 0, gap: 0, atFold: false, minWidth: 0, maxWidth: 0 }

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max)

/** A sidebar `width` wide that cannot be dragged. */
const fixed = (mode: LayoutMode, width: number, gap = 0, atFold = false): Layout => ({
  mode,
  sidebarWidth: width,
  gap,
  atFold,
  minWidth: width,
  maxWidth: width,
})

/**
 * The layout for a window `width` × `height` (points). `metrics` is the native report, null until
 * it comes and on Android: then only an iPad splits, by its width alone. `preferredWidth`: the
 * sidebar's width as last dragged, kept to what this window allows.
 */
export function deriveLayout(input: {
  width: number
  height: number
  isPad: boolean
  metrics: LayoutMetrics | null
  preferredWidth?: number | null
}): Layout {
  const { width, height } = input
  // A report for another size is from before a turn or a fold, its regions elsewhere now: not used.
  const metrics =
    input.metrics && Math.abs(input.metrics.width - width) <= 0.5 && Math.abs(input.metrics.height - height) <= 0.5
      ? input.metrics
      : input.metrics && { ...input.metrics, reservedRegions: [] }
  const left = metrics?.safeArea.left ?? 0
  const right = metrics?.safeArea.right ?? 0
  // The side bar's room is not the app's: the shell pads it away.
  const usable = width - left - right
  const type = deviceType(input.isPad, metrics)
  if (height < SPLIT_MIN_HEIGHT || usable < DRAG_MIN + CONTENT_MIN) return PHONE
  if (type === 'pad') {
    if (usable < PAD_SPLIT_MIN_WIDTH) return PHONE
  } else if (type !== 'duo-unfolded') {
    return PHONE
  }
  // The fold, when UIKit reports one across the window: the sidebar ends at it, the content
  // starts past it, so neither runs over the crease.
  const fold = metrics?.reservedRegions.find(
    (r) =>
      r.kind === 'division' &&
      r.height >= height / 2 &&
      r.x - left >= DRAG_MIN &&
      width - right - (r.x + r.width) >= CONTENT_MIN,
  )
  if (fold) return fixed('split', fold.x - left, fold.width, true)
  // An unfolded Duo held upright: the sidebar floats over the conversation instead.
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

/** A conversation's reading width at most, centred in a wider column (an iPad's, the sidebar put away). */
export const READING_MAX_WIDTH = 760

/** The padding either side of a conversation in a column `width` wide, at least `min`. */
export function readingPadding(width: number, min: number): number {
  return Math.max(min, Math.round((width - READING_MAX_WIDTH) / 2))
}
