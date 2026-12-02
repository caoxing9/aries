// A list row with the actions behind it, as Mail's: swiped right, the one on
// its leading edge (pin); swiped left, those on its trailing edge (archive).
// A press on an action runs it and closes the row.

import * as Haptics from 'expo-haptics'
import { type ReactNode, useRef } from 'react'
import { Pressable, Text, View } from 'react-native'
import Swipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable'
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

function Actions({ actions, methods }: { actions: SwipeAction[]; methods: SwipeableMethods }) {
  return (
    <View className="flex-row">
      {actions.map((a) => (
        <Pressable
          key={a.label}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
            methods.close()
            a.run()
          }}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          className={`items-center justify-center gap-1 ${a.tone} active:opacity-80`}
          style={{ width: WIDTH }}
        >
          <Icon {...a.icon} size={18} color="primary-foreground" />
          <Text className="text-xs font-medium text-primary-foreground" numberOfLines={1}>
            {a.label}
          </Text>
        </Pressable>
      ))}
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
  return (
    <Swipeable
      ref={ref}
      friction={1.6}
      leftThreshold={WIDTH * 0.6}
      rightThreshold={WIDTH * 0.6}
      overshootLeft={false}
      overshootRight={false}
      onSwipeableWillOpen={() => {
        void Haptics.selectionAsync()
        if (openRow && openRow !== ref.current) openRow.close()
        openRow = ref.current
      }}
      onSwipeableClose={() => {
        if (openRow === ref.current) openRow = null
      }}
      renderLeftActions={
        leading.length ? (_p, _t, methods) => <Actions actions={leading} methods={methods} /> : undefined
      }
      renderRightActions={
        trailing.length ? (_p, _t, methods) => <Actions actions={trailing} methods={methods} /> : undefined
      }
    >
      {children}
    </Swipeable>
  )
}
