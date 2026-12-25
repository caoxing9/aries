import { create } from 'zustand'

export const SUMMARY_CARD_WIDTH = 372
export const SUMMARY_PIN_RESERVE = 396
export const SUMMARY_PIN_HIDE_BELOW = 980
export const SUMMARY_PIN_SHOW_AT = 1020

export interface SummaryState {
  canPin: boolean
  pinned: boolean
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

export function resizeSummaryPane(s: SummaryState, paneWidth: number): SummaryState {
  if (!Number.isFinite(paneWidth) || paneWidth <= 0) return s
  const nextCanPin = s.canPin ? paneWidth >= SUMMARY_PIN_HIDE_BELOW : paneWidth >= SUMMARY_PIN_SHOW_AT
  if (nextCanPin === s.canPin) return s
  if (nextCanPin) {
    return { canPin: true, pinned: s.pinned || s.peek, peek: false }
  }
  return { canPin: false, pinned: s.pinned, peek: false }
}

export function toggleSummaryState(s: SummaryState): SummaryState {
  if (s.canPin) {
    return { ...s, pinned: !s.pinned, peek: false }
  }
  if (s.peek) {
    return { ...s, pinned: false, peek: false }
  }
  return { ...s, peek: true }
}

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
