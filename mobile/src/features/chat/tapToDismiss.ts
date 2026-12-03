// A tap anywhere on the conversation puts the keyboard away, as Feishu's and
// Messages' do: on a line, a tool's row, a picture as well as between them
// (the list's own `keyboardShouldPersistTaps` keeps the keyboard for a tap a
// row takes). Only a tap: a drag scrolls (and pulls the keyboard down with
// it, the list's interactive dismissal), a long press selects or opens a
// line's menu, a second finger zooms; none of those put it away.
//
// Put away natively (keyboard-controller resigns whatever holds the keys):
// the composer is a native view, not React Native's `TextInput`, so
// `Keyboard.dismiss()`, which blurs only the latter, leaves it up.

import { useMemo, useRef } from 'react'
import type { GestureResponderEvent } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'

/** Further than this and it was a drag, not a tap. */
const SLOP = 10
/** Held this long and it was a long press (Pressable's own delay). */
const LONG_PRESS_MS = 500

type Start = { id: string; x: number; y: number; at: number }

/** Touch handlers for the conversation's view: they watch, they take no touch from what is under them. */
export function useTapToDismiss() {
  const start = useRef<Start | null>(null)
  return useMemo(
    () => ({
      onTouchStart: (e: GestureResponderEvent) => {
        const { touches, identifier, pageX, pageY } = e.nativeEvent
        // A second finger: not a tap, whichever lifts first.
        start.current = touches.length > 1 ? null : { id: String(identifier), x: pageX, y: pageY, at: Date.now() }
      },
      onTouchEnd: (e: GestureResponderEvent) => {
        const s = start.current
        start.current = null
        const { identifier, pageX, pageY } = e.nativeEvent
        if (!s || s.id !== String(identifier)) return
        if (Math.abs(pageX - s.x) > SLOP || Math.abs(pageY - s.y) > SLOP) return
        if (Date.now() - s.at >= LONG_PRESS_MS) return
        if (KeyboardController.isVisible()) void KeyboardController.dismiss()
      },
      onTouchCancel: () => {
        start.current = null
      },
    }),
    [],
  )
}
