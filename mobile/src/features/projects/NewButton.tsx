// The round glass button that starts a new conversation (the NSH app's,
// beside its tab bar): 56 pt, bottom right, over the system's tab bar.

import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import { router } from 'expo-router'
import { Keyboard, Platform, Pressable, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Icon } from '@/components/Icon'
import { t, useZh } from '@/lib/i18n'

/** How tall the system's tab bar is over the home indicator's room. */
const TAB_BAR = Platform.OS === 'ios' ? 49 : 80
const SIZE = 56

export function NewConversationButton() {
  useZh()
  const insets = useSafeAreaInsets()
  const open = () => {
    Keyboard.dismiss()
    router.push('/new')
  }
  const button = (
    <Pressable
      onPress={open}
      accessibilityRole="button"
      accessibilityLabel={t('New conversation')}
      className="flex-1 items-center justify-center rounded-full active:opacity-60"
    >
      <Icon sf="square.and.pencil" md="edit" size={22} weight="medium" />
    </Pressable>
  )
  const glass = isLiquidGlassAvailable()
  return (
    <View pointerEvents="box-none" className="absolute right-4" style={{ bottom: insets.bottom + TAB_BAR + 12 }}>
      {glass ? (
        <GlassView isInteractive style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2 }}>
          {button}
        </GlassView>
      ) : (
        <View
          className="rounded-full border border-border bg-card"
          style={{ width: SIZE, height: SIZE, shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 6 }}
        >
          {button}
        </View>
      )}
    </View>
  )
}
