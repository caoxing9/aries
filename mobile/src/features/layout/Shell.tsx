// Around the app's screens: on a phone, nothing; on a wide window (an iPad,
// an unfolded iPhone Duo) the sidebar of conversations beside them, or
// floating over them on a Duo held upright. Kept off a Duo's fold (the
// sidebar ends at it, the content starts past it) and off its vertical bar.
//
// The screens are always the same element in the same place, whatever the
// layout: folding or turning the phone keeps where one is.

import { useEffect, type ReactNode } from 'react'
import { BackHandler, Platform, Pressable, StyleSheet, View } from 'react-native'
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from 'react-native-gesture-handler'
import Animated, { Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated'
import { initialWindowMetrics, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'
import { MarkVisibility } from '@/components/WorkingMark'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { setSidebarWidth, useLayout, useSidebar } from '@/lib/useLayout'
import { Sidebar } from './Sidebar'

/** Lody's (and iOS's) curve for the sidebar going away and coming back. */
const SLIDE = { duration: 220, easing: Easing.bezier(0.32, 0.72, 0, 1) }
/** The strip over the divider a drag starts in, half each side of it. */
const GRIP = 12

export function Shell({ children }: { children: ReactNode }) {
  const { mode, sidebarWidth, gap, atFold, minWidth, maxWidth, metrics } = useLayout()
  const hidden = useSidebar((s) => s.hidden)
  const insets = useSafeAreaInsets()
  const c = useColors()
  // A Duo's vertical bar (its clock and battery, unfolded) is the system's: nothing under it.
  const side = metrics?.hasHinge ? { left: insets.left, right: insets.right } : { left: 0, right: 0 }
  // At a fold the sidebar stays: put away, the content would run over the crease.
  const shown = mode === 'split' && (!hidden || atFold)
  // Between the sidebar and the content: the fold, left empty, else a hairline.
  const sep = gap > 0 ? gap : StyleSheet.hairlineWidth
  // The sidebar's width as drawn (`base`, live while dragged) and its column's, the divider with it
  // (0 put away: the column slides shut, the sidebar out past its edge, as Lody's does).
  const base = useSharedValue(sidebarWidth)
  const column = useSharedValue(shown ? sidebarWidth + sep : 0)
  const dragging = useSharedValue(0)
  useEffect(() => {
    base.value = sidebarWidth
    column.value = withTiming(shown ? sidebarWidth + sep : 0, SLIDE)
  }, [sidebarWidth, sep, shown, base, column])
  const columnStyle = useAnimatedStyle(() => ({ width: column.value }))
  const sidebarStyle = useAnimatedStyle(() => ({ width: base.value }))
  return (
    <View
      style={{
        flex: 1,
        flexDirection: 'row',
        paddingLeft: side.left,
        paddingRight: side.right,
        backgroundColor: c.background,
      }}
    >
      {mode === 'split' && (
        <Animated.View
          style={[{ overflow: 'hidden' }, columnStyle]}
          accessibilityElementsHidden={!shown}
          importantForAccessibility={shown ? 'auto' : 'no-hide-descendants'}
        >
          <View style={{ position: 'absolute', top: 0, bottom: 0, right: 0, flexDirection: 'row' }}>
            <Animated.View style={sidebarStyle}>
              {/* Its own safe area: the sidebar's insets, not the window's. */}
              <SafeAreaProvider initialMetrics={initialWindowMetrics}>
                <MarkVisibility visible={shown}>
                  <Sidebar />
                </MarkVisibility>
              </SafeAreaProvider>
            </Animated.View>
            <View style={{ width: sep, backgroundColor: gap > 0 ? undefined : c.border }} />
          </View>
        </Animated.View>
      )}
      <View style={{ flex: 1 }}>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>{children}</SafeAreaProvider>
        {mode === 'overlay' && <Floating width={sidebarWidth} />}
      </View>
      {shown && !atFold && minWidth < maxWidth && (
        <Grip
          left={side.left}
          sep={sep}
          min={minWidth}
          max={maxWidth}
          base={base}
          column={column}
          dragging={dragging}
        />
      )}
    </View>
  )
}

type Shared = ReturnType<typeof useSharedValue<number>>

/**
 * The divider's grip, as Paseo's: a drag across it sets the sidebar's width (kept for next time),
 * only a sideways one (a drag down it still scrolls what is under it); a double tap gives the
 * sidebar back its own width. Not at a fold: the sidebar ends there.
 */
function Grip({
  left,
  sep,
  min,
  max,
  base,
  column,
  dragging,
}: {
  left: number
  sep: number
  min: number
  max: number
  base: Shared
  column: Shared
  dragging: Shared
}) {
  const c = useColors()
  const start = useSharedValue(0)
  const pan = usePanGesture({
    activeOffsetX: [-6, 6],
    failOffsetY: [-12, 12],
    onActivate: () => {
      'worklet'
      start.value = base.value
      dragging.value = withTiming(1, { duration: 120 })
    },
    onUpdate: (e) => {
      'worklet'
      const w = Math.min(Math.max(start.value + e.translationX, min), max)
      base.value = w
      column.value = w + sep
    },
    onDeactivate: () => {
      'worklet'
      dragging.value = withTiming(0, { duration: 200 })
      scheduleOnRN(setSidebarWidth, base.value)
    },
  })
  const reset = useTapGesture({
    numberOfTaps: 2,
    onActivate: () => {
      'worklet'
      scheduleOnRN(setSidebarWidth, null)
    },
  })
  const gesture = useCompetingGestures(pan, reset)
  const at = useAnimatedStyle(() => ({ left: left + column.value - GRIP / 2 }))
  // A faint pill on the hairline, in clay and wider while dragged.
  const pill = useAnimatedStyle(() => ({
    width: 4 + dragging.value * 2,
    opacity: 0.55 + dragging.value * 0.45,
  }))
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        style={[
          { position: 'absolute', top: 0, bottom: 0, width: GRIP, alignItems: 'center', justifyContent: 'center' },
          at,
        ]}
        accessibilityRole="adjustable"
        accessibilityLabel={t('Resize sidebar')}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={(e) => {
          const step = e.nativeEvent.actionName === 'increment' ? 24 : -24
          setSidebarWidth(Math.min(Math.max(base.value + step, min), max))
        }}
      >
        <Animated.View style={[{ height: 40, borderRadius: 3, backgroundColor: c['muted-foreground'] }, pill]} />
      </Animated.View>
    </GestureDetector>
  )
}

/** The sidebar over the content, sliding in from its edge; a tap beside it puts it away. */
function Floating({ width }: { width: number }) {
  const c = useColors()
  const open = useSidebar((s) => s.open)
  const shown = useSharedValue(0)
  useEffect(() => {
    shown.value = open ? withSpring(1, { damping: 28, stiffness: 260 }) : withTiming(0, { duration: 200 })
  }, [open, shown])
  // Folded or turned while open, it opens closed next time.
  useEffect(() => () => useSidebar.setState({ open: false }), [])
  // Android's back (the key or the edge swipe) puts it away first, as a drawer's does, before leaving the screen.
  useEffect(() => {
    if (!open) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      useSidebar.setState({ open: false })
      return true
    })
    return () => sub.remove()
  }, [open])
  const panel = useAnimatedStyle(() => ({ transform: [{ translateX: (shown.value - 1) * (width + 24) }] }))
  const dim = useAnimatedStyle(() => ({ opacity: shown.value * 0.25 }))
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={open ? 'box-none' : 'none'}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: '#000' }, dim]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => useSidebar.setState({ open: false })}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
        />
      </Animated.View>
      <Animated.View
        style={[
          {
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: 0,
            width,
            shadowColor: '#000',
            shadowOpacity: 0.18,
            shadowRadius: 24,
            shadowOffset: { width: 4, height: 0 },
          },
          // Android draws no shadow* props: its own elevation, which needs a fill to cast from.
          Platform.OS === 'android' && { elevation: 16, backgroundColor: c.background },
          panel,
        ]}
        accessibilityViewIsModal={open}
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
      >
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          <MarkVisibility visible={open}>
            <Sidebar />
          </MarkVisibility>
        </SafeAreaProvider>
      </Animated.View>
    </View>
  )
}
