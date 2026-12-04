// Adaptive layout state machine for the floating Summary (摘要) card:
// - When the conversation pane has enough room (`canPin`), clicking the trigger
//   pins the floating card persistently (conversation content smoothly yields
//   right-side room; outside clicks and Escape do not close it; only clicking
//   the trigger closes it).
// - When the pane narrows below `SUMMARY_PIN_HIDE_BELOW` (e.g. opening or
//   widening the right Explorer), a pinned card auto-hides while keeping its
//   pinned intent.
// - When the pane widens back to `>= SUMMARY_PIN_SHOW_AT` (40px hysteresis so
//   dragging near the threshold never flickers), the pinned card auto-restores.
// - While the pane is too narrow to pin, clicking the trigger opens a temporary
//   overlay (`peek`) over the content without squeezing it; clicking outside
//   dismisses only the temporary overlay (keeping any prior pinned intent),
//   while Escape keeps it open and clicking the trigger again clears both.

import { create } from 'zustand'

export const SUMMARY_CARD_WIDTH = 372
/** Right padding reserved for a pinned floating card (372px card + 12px edge + 12px gap). */
export const SUMMARY_PIN_RESERVE = 396
/** Below this conversation-pane width, a pinned card auto-hides. */
export const SUMMARY_PIN_HIDE_BELOW = 980
/** At or above this conversation-pane width, a pinned card can show / auto-restore. */
export const SUMMARY_PIN_SHOW_AT = 1020

export interface SummaryState {
  /** Whether the conversation pane currently has room for a pinned card. */
  canPin: boolean
  /** User wants Summary kept open whenever there is room. */
  pinned: boolean
  /** Temporary overlay opened manually while `canPin` is false. */
  peek: boolean
}

export type SummaryDisplayMode = 'hidden' | 'pinned' | 'overlay'

export function initialSummaryState(paneWidth = SUMMARY_PIN_SHOW_AT): SummaryState {
  return {
    canPin: paneWidth >= SUMMARY_PIN_SHOW_AT,
    pinned: false,
    peek: false,
  }
}

export function summaryDisplayMode(s: SummaryState): SummaryDisplayMode {
  if (s.canPin) return s.pinned ? 'pinned' : 'hidden'
  return s.peek ? 'overlay' : 'hidden'
}

/** Update `canPin` with hysteresis as the conversation pane resizes. */
export function resizeSummaryPane(s: SummaryState, paneWidth: number): SummaryState {
  if (!Number.isFinite(paneWidth) || paneWidth <= 0) return s
  const nextCanPin = s.canPin ? paneWidth >= SUMMARY_PIN_HIDE_BELOW : paneWidth >= SUMMARY_PIN_SHOW_AT
  if (nextCanPin === s.canPin) return s
  if (nextCanPin) {
    // Widened enough to pin: promote an actively open temporary overlay into a pinned card,
    // or auto-restore a previously pinned card that was auto-hidden.
    return { canPin: true, pinned: s.pinned || s.peek, peek: false }
  }
  // Narrowed below threshold: auto-hide any pinned card without discarding pinned intent.
  return { canPin: false, pinned: s.pinned, peek: false }
}

/** Trigger button click: toggle pinned when wide; open or explicitly close overlay when narrow. */
export function toggleSummaryState(s: SummaryState): SummaryState {
  if (s.canPin) {
    return { ...s, pinned: !s.pinned, peek: false }
  }
  if (s.peek) {
    // Explicitly closing via the trigger clears pinned intent too so widening won't reopen unexpectedly.
    return { ...s, pinned: false, peek: false }
  }
  return { ...s, peek: true }
}

/** Outside pointer-down: closes only the temporary overlay, preserving any prior pinned intent. */
export function dismissSummaryOutsideState(s: SummaryState): SummaryState {
  if (s.canPin || !s.peek) return s
  return { ...s, peek: false }
}

export const useSummaryLayout = create<SummaryState>(() => initialSummaryState())

export function syncSummaryPaneWidth(paneWidth: number): void {
  useSummaryLayout.setState((s) => resizeSummaryPane(s, paneWidth))
}

export function toggleSummary(): void {
  useSummaryLayout.setState((s) => toggleSummaryState(s))
}

export function dismissSummaryOutside(): void {
  useSummaryLayout.setState((s) => dismissSummaryOutsideState(s))
}

export function resetSummaryPeek(): void {
  useSummaryLayout.setState((s) => (s.peek ? { ...s, peek: false } : s))
}
