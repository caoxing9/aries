// Android's long press on a list row: its actions as the system's popup
// menu. Android's lists put a row's actions there (swiping is Mail's idiom);
// iOS rows are left as they are, children passed through.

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

/**
 * The row's own Pressable's `onLongPress`, on Android: the system's long-press thud as the menu opens, and the
 * press then taken as a long one (without an `onLongPress`, letting go after the menu opened would open the row
 * too). Nothing on iOS, where the row has no long press.
 */
export const rowLongPress: (() => void) | undefined = ANDROID
  ? () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy)
  : undefined

/** Around a row (a Pressable given `onLongPress={rowLongPress}`): `items` from a long press anywhere on it. */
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
