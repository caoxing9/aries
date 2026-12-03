// A list row with the actions behind it, as Mail's: swiped right, the one on
// its leading edge (pin); swiped left, those on its trailing edge (archive).
// A press on an action runs it and closes the row. Swiped on past half the
// row, the outermost action stretches across, a tick says it is armed, and
// letting go runs it, no press needed; back short of there, it is not.

import * as Haptics from 'expo-haptics'
import { type ReactNode, useRef } from 'react'
import { Pressable, Text, useWindowDimensions, View } from 'react-native'
import Swipeable, {
  type SwipeableMethods,
  SwipeDirection,
} from 'react-native-gesture-handler/ReanimatedSwipeable'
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

const WIDTH = 78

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
  armed,
  methods,
}: {
  actions: SwipeAction[]
  side: 'leading' | 'trailing'
  translation: SharedValue<number>
  armed: Armed
  methods: SwipeableMethods
}) {
  const { width: rowWidth } = useWindowDimensions()
  const sign = side === 'leading' ? 1 : -1
  const rest = actions.length * WIDTH
  const threshold = Math.max(rowWidth * 0.5, rest + 48)
  // The one at the edge of the screen is the one a long swipe runs.
  const outer = side === 'leading' ? 0 : actions.length - 1
  const lift = useSharedValue(0)

  useAnimatedReaction(
    () => sign * translation.value > threshold,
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
  const strip = useAnimatedStyle(() => ({ width: rest + extra() }))
  const grow = useAnimatedStyle(() => ({ width: WIDTH + extra() }))
  // Armed, its icon springs from the screen edge to the row's.
  const face = useAnimatedStyle(() => ({
    transform: [{ translateX: sign * lift.value * extra() }],
  }))

  return (
    <View style={{ width: rest }}>
      <Animated.View
        className="absolute bottom-0 top-0 flex-row"
        style={[side === 'leading' ? { left: 0 } : { right: 0 }, strip]}
      >
        {actions.map((a, i) =>
          i === outer ? (
            <Animated.View key={a.label} style={grow}>
              <Pressable
                onPress={() => press(a, methods)}
                accessibilityRole="button"
                accessibilityLabel={a.label}
                className={`flex-1 ${a.tone} active:opacity-80`}
              >
                <Animated.View
                  className="absolute bottom-0 top-0 items-center justify-center gap-1"
                  style={[{ width: WIDTH }, side === 'leading' ? { left: 0 } : { right: 0 }, face]}
                >
                  <Face a={a} />
                </Animated.View>
              </Pressable>
            </Animated.View>
          ) : (
            <Pressable
              key={a.label}
              onPress={() => press(a, methods)}
              accessibilityRole="button"
              accessibilityLabel={a.label}
              className={`items-center justify-center gap-1 ${a.tone} active:opacity-80`}
              style={{ width: WIDTH }}
            >
              <Face a={a} />
            </Pressable>
          ),
        )}
      </Animated.View>
    </View>
  )
}

export function SwipeRow({
  leading = [],
  trailing = [],
  children,
}: {
  leading?: SwipeAction[]
  trailing?: SwipeAction[]
  children: ReactNode
}) {
  const ref = useRef<SwipeableMethods>(null)
  const armed = useSharedValue(0)
  return (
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
              <Actions actions={leading} side="leading" translation={translation} armed={armed} methods={methods} />
            )
          : undefined
      }
      renderRightActions={
        trailing.length
          ? (_p, translation, methods) => (
              <Actions actions={trailing} side="trailing" translation={translation} armed={armed} methods={methods} />
            )
          : undefined
      }
    >
      {children}
    </Swipeable>
  )
}
