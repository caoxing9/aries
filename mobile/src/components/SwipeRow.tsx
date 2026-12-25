import * as Haptics from '@/lib/haptics'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Dimensions, Pressable, Text, View } from 'react-native'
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
import { RowMenu, type RowMenuItem } from './RowMenu'

export { rowLongPress } from './RowMenu'

export interface SwipeAction {
  label: string
  icon: Pick<IconProps, 'sf' | 'md'>
  tone: string
  run: () => void
}

const WIDTH = 78
const OVERSCROLL_PAD = 120

export function longSwipeThreshold(rowWidth: number, actionCount: number): number {
  return Math.max(rowWidth * 0.5, actionCount * WIDTH + 48)
}

export function nextArmedSide(current: number, sign: number, now: boolean): number {
  if (now) return sign
  return current === sign ? 0 : current
}

let openRow: SwipeableMethods | null = null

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
  onArm,
  methods,
}: {
  actions: SwipeAction[]
  side: 'leading' | 'trailing'
  translation: SharedValue<number>
  rowWidth: number
  backdropWidth: number
  onArm: (sign: number, armed: boolean) => void
  methods: SwipeableMethods
}) {
  const sign = side === 'leading' ? 1 : -1
  const rest = actions.length * WIDTH
  const outer = side === 'leading' ? 0 : actions.length - 1
  const outerAction = actions[outer]
  const lift = useSharedValue(0)
  const threshold = longSwipeThreshold(rowWidth, actions.length)

  useAnimatedReaction(
    () => sign * translation.value > threshold,
    (now, before) => {
      if (now === before) return
      if (now || before !== null) scheduleOnRN(onArm, sign, now)
      lift.value = withSpring(now ? 1 : 0, { damping: 22, stiffness: 320 })
      if (now && before !== null) scheduleOnRN(armTick)
    },
    [threshold, sign, onArm],
  )

  const extra = () => {
    'worklet'
    return Math.max(0, sign * translation.value - rest)
  }

  const outerBackdrop = useAnimatedStyle(() => {
    const ext = Math.max(0, sign * translation.value - rest)
    const offset = sign === 1 ? -(backdropWidth - WIDTH) + ext : backdropWidth - WIDTH - ext
    return {
      opacity: sign * translation.value > 0.5 ? 1 : 0,
      transform: [{ translateX: offset }],
    }
  }, [backdropWidth, sign, rest])

  const innerSlide = useAnimatedStyle(() => ({
    transform: [{ translateX: sign * extra() }],
  }))

  const face = useAnimatedStyle(() => ({
    transform: [{ translateX: sign * lift.value * extra() }],
  }))

  return (
    <View style={{ width: rest }}>
      <Animated.View
        pointerEvents="none"
        className={`absolute top-0 bottom-0 ${outerAction.tone}`}
        style={[side === 'leading' ? { left: 0 } : { right: 0 }, { width: backdropWidth }, outerBackdrop]}
      />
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

const NO_ACTIONS: SwipeAction[] = []
const NO_MORE: RowMenuItem[] = []

export function SwipeRow({
  leading = NO_ACTIONS,
  trailing = NO_ACTIONS,
  more = NO_MORE,
  children,
}: {
  leading?: SwipeAction[]
  trailing?: SwipeAction[]
  more?: RowMenuItem[]
  children: ReactNode
}) {
  const ref = useRef<SwipeableMethods>(null)
  const openedRef = useRef<SwipeableMethods | null>(null)
  const armedRef = useRef(0)
  const translationRef = useRef<SharedValue<number> | null>(null)
  const widthRef = useRef(Math.max(Math.ceil(Dimensions.get('window').width), WIDTH))
  const [engaged, setEngaged] = useState(false)

  useEffect(() => {
    return () => {
      if (openedRef.current && openRow === openedRef.current) openRow = null
      openedRef.current = null
    }
  }, [])

  const menuItems = useMemo(
    () => [...leading, ...more, ...trailing.map((a) => ({ ...a, destructive: true }))],
    [leading, more, trailing],
  )

  const handleArm = useCallback((sign: number, now: boolean) => {
    armedRef.current = nextArmedSide(armedRef.current, sign, now)
  }, [])

  const engage = useCallback(() => {
    setEngaged((prev) => (prev ? prev : true))
  }, [])

  const handleLayout = useCallback((e: { nativeEvent: { layout: { width: number } } }) => {
    const w = Math.ceil(e.nativeEvent.layout.width)
    if (w > 0) widthRef.current = w
  }, [])

  const handleWillOpen = useCallback(
    (direction: SwipeDirection) => {
      setEngaged(true)
      const sign = direction === SwipeDirection.RIGHT ? 1 : direction === SwipeDirection.LEFT ? -1 : 0
      const actions = sign === 1 ? leading : sign === -1 ? trailing : NO_ACTIONS
      const threshold = longSwipeThreshold(widthRef.current, actions.length)
      const currentTranslation = translationRef.current?.value ?? 0
      const armed =
        armedRef.current === sign || (sign !== 0 && actions.length > 0 && sign * currentTranslation > threshold)
      const long = armed && sign === 1 ? leading[0] : armed && sign === -1 ? trailing[trailing.length - 1] : undefined
      if (openRow && openRow !== ref.current) openRow.close()
      if (long) {
        armedRef.current = 0
        ref.current?.close()
        long.run()
        return
      }
      void Haptics.selectionAsync()
      openRow = ref.current
      openedRef.current = ref.current
    },
    [leading, trailing],
  )

  const handleClose = useCallback(() => {
    armedRef.current = 0
    if (openRow === ref.current || (openedRef.current && openRow === openedRef.current)) openRow = null
    openedRef.current = null
    setEngaged(false)
  }, [])

  const renderLeftActions = useCallback(
    (_p: SharedValue<number>, translation: SharedValue<number>, methods: SwipeableMethods) => {
      translationRef.current = translation
      if (!engaged) return <View style={{ width: leading.length * WIDTH }} />
      const rowWidth = widthRef.current
      const backdropWidth = Math.max(rowWidth + OVERSCROLL_PAD, WIDTH)
      return (
        <Actions
          actions={leading}
          side="leading"
          translation={translation}
          rowWidth={rowWidth}
          backdropWidth={backdropWidth}
          onArm={handleArm}
          methods={methods}
        />
      )
    },
    [engaged, leading, handleArm],
  )

  const renderRightActions = useCallback(
    (_p: SharedValue<number>, translation: SharedValue<number>, methods: SwipeableMethods) => {
      translationRef.current = translation
      if (!engaged) return <View style={{ width: trailing.length * WIDTH }} />
      const rowWidth = widthRef.current
      const backdropWidth = Math.max(rowWidth + OVERSCROLL_PAD, WIDTH)
      return (
        <Actions
          actions={trailing}
          side="trailing"
          translation={translation}
          rowWidth={rowWidth}
          backdropWidth={backdropWidth}
          onArm={handleArm}
          methods={methods}
        />
      )
    },
    [engaged, trailing, handleArm],
  )

  if (!leading.length && !trailing.length) {
    return <RowMenu items={menuItems}>{children}</RowMenu>
  }

  return (
    <View style={{ overflow: 'hidden' }} onLayout={handleLayout}>
      <Swipeable
        ref={ref}
        friction={1}
        leftThreshold={WIDTH * 0.6}
        rightThreshold={WIDTH * 0.6}
        overshootLeft={leading.length > 0}
        overshootRight={trailing.length > 0}
        onSwipeableOpenStartDrag={engage}
        onSwipeableWillOpen={handleWillOpen}
        onSwipeableClose={handleClose}
        renderLeftActions={leading.length ? renderLeftActions : undefined}
        renderRightActions={trailing.length ? renderRightActions : undefined}
      >
        <RowMenu items={menuItems}>{children}</RowMenu>
      </Swipeable>
    </View>
  )
}
