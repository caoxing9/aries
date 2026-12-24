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
 * The bar's right on iOS: the computer in use first, on a glass of its own (it says where the
 * phone is, the buttons act), then `items` on theirs (the system's magnifier, when there is one,
 * comes last). `chats`: over the conversations (`HostChip`).
 */
export function hostFirst(items: NativeStackHeaderItem[] = [], chats = false): NativeStackHeaderItem[] {
  // Off the bar's shared glass: the chip draws its own, so the buttons keep theirs to themselves.
  return [{ type: 'custom', element: <HostChip ownGlass chats={chats} />, hidesSharedBackground: true }, ...items]
}

/** The computer in use alone on the bar's right. */
export function withHostChip() {
  return {
    unstable_headerRightItems: () => hostFirst(),
    headerRight: () => <HostChip />,
  }
}
