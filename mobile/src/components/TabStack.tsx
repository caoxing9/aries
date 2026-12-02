// A tab's own navigation stack, as iOS draws one: the title in the bar
// itself (no large title over the list, as T3 Code's phone app has it), the
// list scrolling under the bar (Liquid Glass's edge on iOS 26, a blur
// before), the bar's buttons the system's own. Android: a plain bar.

import { isLiquidGlassAvailable } from 'expo-glass-effect'
import { Stack } from 'expo-router'
import type { NativeStackHeaderItem } from 'expo-router/native-stack'
import { useRef } from 'react'
import { Platform, type SectionList } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useColors } from '@/lib/theme'
import { HostChip } from './HostChip'

const IOS = Platform.OS === 'ios'

export function TabStack() {
  const c = useColors()
  return (
    <Stack
      screenOptions={{
        headerLargeTitleEnabled: false,
        headerTransparent: IOS,
        headerBlurEffect: IOS && !isLiquidGlassAvailable() ? 'systemChromeMaterial' : undefined,
        headerShadowVisible: false,
        headerStyle: IOS ? undefined : { backgroundColor: c.grouped },
        headerTitleStyle: { color: c.foreground },
        headerTintColor: c.primary,
        contentStyle: { backgroundColor: c.grouped },
      }}
    />
  )
}

/**
 * The bar's right on iOS: the computer in use first, on a glass of its own (it says where the
 * phone is, the buttons act), then `items` on theirs (the system's magnifier, when there is one,
 * comes last).
 */
export function hostFirst(items: NativeStackHeaderItem[] = []): NativeStackHeaderItem[] {
  // Off the bar's shared glass: the chip draws its own, so the buttons keep theirs to themselves.
  return [{ type: 'custom', element: <HostChip ownGlass />, hidesSharedBackground: true }, ...items]
}

/** The bar's own height under the status bar, its title on one line (UIKit's compact bar). */
const BAR = 44

/**
 * The search under a tab's title out of sight until the list is pulled down, as Notes' and Mail's:
 * UIKit shows it as the screen first opens, so once the list has rows it is scrolled by the search's
 * height, the rows' top just under the bar (the bar folds the search away as the list goes up). iOS
 * only; spread on the list.
 */
export function useTuckedSearch<T, S>(enabled = true) {
  const top = useSafeAreaInsets().top
  const ref = useRef<SectionList<T, S>>(null)
  const done = useRef(false)
  const onContentSizeChange = (_w: number, h: number) => {
    if (!IOS || !enabled || done.current || h <= 0) return
    done.current = true
    ref.current?.getScrollResponder()?.scrollTo({ y: -(top + BAR), animated: false })
  }
  return { ref, onContentSizeChange }
}

/** The computer in use alone on the bar's right. */
export function withHostChip() {
  return {
    unstable_headerRightItems: () => hostFirst(),
    headerRight: () => <HostChip />,
  }
}
