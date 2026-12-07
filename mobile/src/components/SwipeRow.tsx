// A list row with the actions behind it, as Mail's: swiped right, the one on
// its leading edge (pin); swiped left, those on its trailing edge (archive).
// A press on an action runs it and closes the row. Swiped on past half the
// row, the outermost action stretches across, a tick says it is armed, and
// letting go runs it, no press needed; back short of there, it is not.
// Driven entirely with GPU transforms (no per-frame `width` layout animations).
// On Android, where a list row's actions are a long press away (swiping is
// Mail's, not Android's), a long press opens them, and `more`, as a popup menu.

import { MenuView } from '@react-native-menu/menu'
import * as Haptics from '@/lib/haptics'
import { type ReactNode, useRef, useState } from 'react'
import { Dimensions, Platform, Pressable, Text, View } from 'react-native'
import Swipeable, { type SwipeableMethods, SwipeDirection } from 'react-native-gesture-handler/ReanimatedSwipeable'
import Animated, {
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'
import { Icon, type IconProps } from './Icon'

export interface SwipeAction {
  label: string
  icon: Pick<IconProps, 'sf' | 'md'>
  /** A background class (`bg-primary`, `bg-destructive`…). */
  tone: string
  run: () => void
}

/** A menu's further entry, on Android's long press only (Rename, which swiping has no room for). */
export interface RowMenuItem {
  label: string
  destructive?: boolean
  run: () => void
}

/**
 * The row's own Pressable's `onLongPress`, on Android: the system's long-press thud as the menu opens, and the
 * press then taken as a long one (without an `onLongPress`, letting go after the menu opened would open the row
 * too). Nothing on iOS, where the row has no long press.
 */
export const rowLongPress: (() => void) | undefined =
  Platform.OS === 'android' ? () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy) : undefined

const WIDTH = 78
const OVERSCROLL_PAD = 120

/** The row open now: opening another closes it, as in Mail. */
let openRow: SwipeableMethods | null = null

/** 1 when let go now would run the leading action, -1 the trailing one, else 0. */
type Armed = SharedValue<number>

function armTick() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
}

function press(a: SwipeAction, methods: SwipeableMethods) {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  methods.close()
  a.run()
}

function Face({ a }: { a: SwipeAction }) {
  return (
    <>
      <Icon {...a.icon} size={18} color="primary-foreground" />
      <Text className="text-xs font-medium text-primary-foreground" numberOfLines={1}>
        {a.label}
      </Text>
    </>
  )
}

function Actions({
  actions,
  side,
  translation,
  rowWidth,
  backdropWidth,
  armed,
  methods,
}: {
  actions: SwipeAction[]
  side: 'leading' | 'trailing'
  translation: SharedValue<number>
  rowWidth: SharedValue<number>
  backdropWidth: number
  armed: Armed
  methods: SwipeableMethods
}) {
  const sign = side === 'leading' ? 1 : -1
  const rest = actions.length * WIDTH
  // The one at the edge of the screen is the one a long swipe runs.
  const outer = side === 'leading' ? 0 : actions.length - 1
  const outerAction = actions[outer]
  const lift = useSharedValue(0)

  useAnimatedReaction(
    () => {
      const threshold = Math.max(rowWidth.value * 0.5, rest + 48)
      return sign * translation.value > threshold
    },
    (now, before) => {
      if (now === before) return
      if (now) armed.value = sign
      else if (armed.value === sign) armed.value = 0
      lift.value = withSpring(now ? 1 : 0, { damping: 22, stiffness: 320 })
      if (now && before !== null) scheduleOnRN(armTick)
    },
  )

  // Past where the actions rest, the outer one takes up what the row uncovers.
  const extra = () => {
    'worklet'
    return Math.max(0, sign * translation.value - rest)
  }

  // GPU-only backdrop fill sized to >= measured row width: translated into the uncovered gap without animating `width`.
  const outerBackdrop = useAnimatedStyle(() => {
    const ext = Math.max(0, sign * translation.value - rest)
    const offset = sign === 1 ? -(backdropWidth - WIDTH) + ext : backdropWidth - WIDTH - ext
    return {
      opacity: sign * translation.value > 0.5 ? 1 : 0,
      transform: [{ translateX: offset }],
    }
  }, [backdropWidth, sign, rest])

  // Any inner action slides smoothly outward with the row's edge.
  const innerSlide = useAnimatedStyle(() => ({
    transform: [{ translateX: sign * extra() }],
  }))

  // Armed, the outermost action's icon springs from the screen edge to the row's.
  const face = useAnimatedStyle(() => ({
    transform: [{ translateX: sign * lift.value * extra() }],
  }))

  return (
    <View style={{ width: rest }}>
      {/* Outer action's full-stretch GPU backdrop */}
      <Animated.View
        pointerEvents="none"
        className={`absolute top-0 bottom-0 ${outerAction.tone}`}
        style={[side === 'leading' ? { left: 0 } : { right: 0 }, { width: backdropWidth }, outerBackdrop]}
      />
      {/* Outer action's tap target & icon */}
      <Animated.View
        className="absolute top-0 bottom-0"
        style={[side === 'leading' ? { left: 0 } : { right: 0 }, { width: WIDTH }, face]}
      >
        <Pressable
          onPress={() => press(outerAction, methods)}
          accessibilityRole="button"
          accessibilityLabel={outerAction.label}
          className="flex-1 items-center justify-center gap-1 active:opacity-80"
        >
          <Face a={outerAction} />
        </Pressable>
      </Animated.View>
      {/* Inner actions (when > 1 action on a side) */}
      {actions.map((a, i) => {
        if (i === outer) return null
        const edgeOffset = side === 'leading' ? { left: i * WIDTH } : { right: (actions.length - 1 - i) * WIDTH }
        return (
          <Animated.View
            key={a.label}
            className="absolute top-0 bottom-0"
            style={[edgeOffset, { width: WIDTH }, innerSlide]}
          >
            <Pressable
              onPress={() => press(a, methods)}
              accessibilityRole="button"
              accessibilityLabel={a.label}
              className={`flex-1 items-center justify-center gap-1 ${a.tone} active:opacity-80`}
            >
              <Face a={a} />
            </Pressable>
          </Animated.View>
        )
      })}
    </View>
  )
}

export function SwipeRow({
  leading = [],
  trailing = [],
  more = [],
  children,
}: {
  leading?: SwipeAction[]
  trailing?: SwipeAction[]
  /** On Android's long-press menu only, between the leading actions and the trailing ones. */
  more?: RowMenuItem[]
  children: ReactNode
}) {
  const ref = useRef<SwipeableMethods>(null)
  const armed = useSharedValue(0)
  const rowWidth = useSharedValue(Math.max(Math.ceil(Dimensions.get('window').width), WIDTH))
  const [backdropWidth, setBackdropWidth] = useState(() =>
    Math.max(Math.ceil(Dimensions.get('window').width) + OVERSCROLL_PAD, WIDTH),
  )
  return (
    <View
      style={{ overflow: 'hidden' }}
      onLayout={(e) => {
        const w = Math.ceil(e.nativeEvent.layout.width)
        if (w > 0) {
          rowWidth.value = w
          const needed = Math.max(w + OVERSCROLL_PAD, WIDTH)
          if (needed > backdropWidth) setBackdropWidth(needed)
        }
      }}
    >
      <Swipeable
        ref={ref}
        friction={1}
        leftThreshold={WIDTH * 0.6}
        rightThreshold={WIDTH * 0.6}
        overshootLeft={leading.length > 0}
        overshootRight={trailing.length > 0}
        onSwipeableWillOpen={(direction) => {
          const side = armed.value
          const long =
            side === 1 && direction === SwipeDirection.RIGHT
              ? leading[0]
              : side === -1 && direction === SwipeDirection.LEFT
                ? trailing[trailing.length - 1]
                : undefined
          if (openRow && openRow !== ref.current) openRow.close()
          if (long) {
            armed.value = 0
            ref.current?.close()
            long.run()
            return
          }
          void Haptics.selectionAsync()
          openRow = ref.current
        }}
        onSwipeableClose={() => {
          if (openRow === ref.current) openRow = null
        }}
        renderLeftActions={
          leading.length
            ? (_p, translation, methods) => (
                <Actions
                  actions={leading}
                  side="leading"
                  translation={translation}
                  rowWidth={rowWidth}
                  backdropWidth={backdropWidth}
                  armed={armed}
                  methods={methods}
                />
              )
            : undefined
        }
        renderRightActions={
          trailing.length
            ? (_p, translation, methods) => (
                <Actions
                  actions={trailing}
                  side="trailing"
                  translation={translation}
                  rowWidth={rowWidth}
                  backdropWidth={backdropWidth}
                  armed={armed}
                  methods={methods}
                />
              )
            : undefined
        }
      >
        {Platform.OS === 'android' ? (
          <LongPressMenu items={[...leading, ...more, ...trailing.map((a) => ({ ...a, destructive: true }))]}>
            {children}
          </LongPressMenu>
        ) : (
          children
        )}
      </Swipeable>
    </View>
  )
}

/** Android: the row's actions as the system's popup menu, from a long press anywhere on it. */
function LongPressMenu({ items, children }: { items: RowMenuItem[]; children: ReactNode }) {
  if (!items.length) return children
  return (
    <MenuView
      shouldOpenOnLongPress
      actions={items.map((a, i) => ({
        id: String(i),
        title: a.label,
        attributes: a.destructive ? { destructive: true } : undefined,
      }))}
      onPressAction={({ nativeEvent }) => items[Number(nativeEvent.event)]?.run()}
    >
      {children}
    </MenuView>
  )
}
