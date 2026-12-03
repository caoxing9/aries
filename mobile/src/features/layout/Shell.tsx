// Around the app's screens: on a phone, nothing; on a wide window (an iPad,
// an unfolded iPhone Duo) the sidebar of conversations beside them, or
// floating over them on a Duo held upright. Kept off a Duo's fold (the
// sidebar ends at it, the content starts past it) and off its vertical bar.
//
// The screens are always the same element in the same place, whatever the
// layout: folding or turning the phone keeps where one is.

import { useEffect, type ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated'
import { initialWindowMetrics, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { useLayout, useSidebar } from '@/lib/useLayout'
import { Sidebar } from './Sidebar'

export function Shell({ children }: { children: ReactNode }) {
  const { mode, sidebarWidth, gap, atFold, metrics } = useLayout()
  const hidden = useSidebar((s) => s.hidden)
  const insets = useSafeAreaInsets()
  const c = useColors()
  // A Duo's vertical bar (its clock and battery, unfolded) is the system's: nothing under it.
  const side = metrics?.hasHinge ? { left: insets.left, right: insets.right } : { left: 0, right: 0 }
  // At a fold the sidebar stays: put away, the content would run over the crease.
  const beside = mode === 'split' && (!hidden || atFold)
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
      {beside && (
        <View style={{ width: sidebarWidth }}>
          {/* Its own safe area: the sidebar's insets, not the window's. */}
          <SafeAreaProvider initialMetrics={initialWindowMetrics}>
            <Sidebar />
          </SafeAreaProvider>
        </View>
      )}
      {beside &&
        (gap > 0 ? (
          // The fold: left empty, the background across it.
          <View style={{ width: gap }} />
        ) : (
          <View style={{ width: StyleSheet.hairlineWidth, backgroundColor: c.border }} />
        ))}
      <View style={{ flex: 1 }}>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>{children}</SafeAreaProvider>
        {mode === 'overlay' && <Floating width={sidebarWidth} />}
      </View>
    </View>
  )
}

/** The sidebar over the content, sliding in from its edge; a tap beside it puts it away. */
function Floating({ width }: { width: number }) {
  const open = useSidebar((s) => s.open)
  const shown = useSharedValue(0)
  useEffect(() => {
    shown.value = open ? withSpring(1, { damping: 28, stiffness: 260 }) : withTiming(0, { duration: 200 })
  }, [open, shown])
  // Folded or turned while open, it opens closed next time.
  useEffect(() => () => useSidebar.setState({ open: false }), [])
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
          panel,
        ]}
        accessibilityViewIsModal={open}
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
      >
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          <Sidebar />
        </SafeAreaProvider>
      </Animated.View>
    </View>
  )
}
