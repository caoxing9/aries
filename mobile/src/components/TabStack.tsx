// A tab's own navigation stack, as iOS draws one: the title in the bar
// itself (no large title over the list, as T3 Code's phone app has it), the
// list scrolling under the bar (Liquid Glass's edge on iOS 26, a blur
// before), the bar's buttons the system's own. Android: a plain bar.

import { isLiquidGlassAvailable } from 'expo-glass-effect'
import { Stack } from 'expo-router'
import type { NativeStackHeaderItem } from 'expo-router/native-stack'
import { Platform } from 'react-native'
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
 * The bar's right on iOS: the computer in use first, then `items`, all on the bar's one glass (the
 * system's magnifier, when there is one, comes last).
 */
export function hostFirst(items: NativeStackHeaderItem[] = []): NativeStackHeaderItem[] {
  return [{ type: 'custom', element: <HostChip /> }, ...items]
}

/** The computer in use alone on the bar's right. */
export function withHostChip() {
  return {
    unstable_headerRightItems: () => hostFirst(),
    headerRight: () => <HostChip />,
  }
}
