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

export function hostFirst(items: NativeStackHeaderItem[] = [], chats = false): NativeStackHeaderItem[] {
  return [{ type: 'custom', element: <HostChip ownGlass chats={chats} />, hidesSharedBackground: true }, ...items]
}

export function withHostChip() {
  return {
    unstable_headerRightItems: () => hostFirst(),
    headerRight: () => <HostChip />,
  }
}
