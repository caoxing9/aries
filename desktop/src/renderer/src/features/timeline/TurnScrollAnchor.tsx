import { Component, type RefObject } from 'react'
import type { TurnFolds } from '@aries/core/fold'

interface Props {
  scroller: RefObject<HTMLDivElement | null>
  folds?: TurnFolds
  settling: boolean
  atEnd: RefObject<boolean>
  onRestore: () => void
}

type Anchor = { row: HTMLElement; top: number; beforeExpansion?: number } | null

export class TurnScrollAnchor extends Component<Props, unknown, Anchor> {
  getSnapshotBeforeUpdate(prev: Props): Anchor {
    const { scroller, folds, atEnd } = this.props
    const el = scroller.current
    const foldsChanged = prev.folds !== folds
    const settled = !!folds && prev.settling && !this.props.settling
    if (!el || (!foldsChanged && !settled)) return null
    const toggle = foldsChanged && el.querySelector<HTMLElement>('[data-turn-toggle]:focus')
    if (toggle && prev.folds && folds) {
      const beforeExpansion = toggle.getAttribute('aria-expanded') === 'false' ? el.scrollHeight : undefined
      return { row: toggle, top: toggle.getBoundingClientRect().top, beforeExpansion }
    }
    if (atEnd.current) return null
    const frame = el.getBoundingClientRect()
    let previous: HTMLElement | undefined
    for (const row of el.querySelectorAll<HTMLElement>('[data-turn-anchor]')) {
      const rect = row.getBoundingClientRect()
      if (rect.bottom > frame.top) {
        if (rect.top > frame.bottom && previous) return { row: previous, top: frame.top }
        return { row, top: rect.top }
      }
      previous = row
    }
    return null
  }

  componentDidUpdate(_prev: Props, _state: unknown, anchor?: Anchor) {
    const el = this.props.scroller.current
    if (!el || !anchor || !el.contains(anchor.row)) return
    let top = anchor.top
    if (anchor.beforeExpansion !== undefined) {
      const frame = el.getBoundingClientRect()
      const growth = el.scrollHeight - anchor.beforeExpansion
      if (top + anchor.row.offsetHeight + growth > frame.bottom) top = Math.min(top, frame.top + frame.height / 3)
    }
    el.scrollTop += anchor.row.getBoundingClientRect().top - top
    this.props.onRestore()
  }

  render() {
    return null
  }
}
