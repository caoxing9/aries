// A tab's own navigation stack, as iOS draws one: a large title that folds
// into the bar as the list scrolls under it (Liquid Glass's edge on iOS 26,
// a blur before), the bar's buttons the system's own. Android: a plain bar.

import { isLiquidGlassAvailable } from 'expo-glass-effect'
import { Stack } from 'expo-router'
import { Platform } from 'react-native'
import { useColors } from '@/lib/theme'
import { HostChip } from './HostChip'

const IOS = Platform.OS === 'ios'

export function TabStack() {
  const c = useColors()
  return (
    <Stack
      screenOptions={{
        headerLargeTitleEnabled: true,
        headerTransparent: IOS,
        headerBlurEffect: IOS && !isLiquidGlassAvailable() ? 'systemChromeMaterial' : undefined,
        headerShadowVisible: false,
        headerLargeTitleShadowVisible: false,
        headerStyle: IOS ? undefined : { backgroundColor: c.grouped },
        headerTitleStyle: { color: c.foreground },
        headerLargeTitleStyle: { color: c.foreground },
        headerTintColor: c.primary,
        contentStyle: { backgroundColor: c.grouped },
      }}
    />
  )
}

/**
 * The computer in use, on the bar's right: on iOS an item of the bar's own (without the glass it would share
 * with the buttons beside it, the chip has its own fill); `items` before it.
 */
export function withHostChip<T>(items: T[] = []) {
  return {
    unstable_headerRightItems: () => [...items, { type: 'custom' as const, element: <HostChip />, hidesSharedBackground: true }],
    headerRight: () => <HostChip />,
  }
}
