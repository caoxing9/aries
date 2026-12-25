import { useMemo, useRef } from 'react'
import type { GestureResponderEvent } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'

const SLOP = 10
const LONG_PRESS_MS = 500

type Start = { id: string; x: number; y: number; at: number }

export function useTapToDismiss() {
  const start = useRef<Start | null>(null)
  return useMemo(
    () => ({
      onTouchStart: (e: GestureResponderEvent) => {
        const { touches, identifier, pageX, pageY } = e.nativeEvent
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
