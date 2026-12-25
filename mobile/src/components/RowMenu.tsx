import { MenuView } from '@react-native-menu/menu'
import type { ReactNode } from 'react'
import { Platform } from 'react-native'
import * as Haptics from '@/lib/haptics'

const ANDROID = Platform.OS === 'android'

export interface RowMenuItem {
  label: string
  destructive?: boolean
  run: () => void
}

export const rowLongPress: (() => void) | undefined = ANDROID
  ? () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy)
  : undefined

export function RowMenu({ items, children }: { items: RowMenuItem[]; children: ReactNode }) {
  if (!ANDROID || !items.length) return children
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
