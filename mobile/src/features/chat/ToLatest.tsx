// The round button over the composer that takes a conversation back to its
// latest message, shown once it is scrolled back from it.

import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import * as Haptics from 'expo-haptics'
import { Pressable, View } from 'react-native'
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'

const SIZE = 38

export function ToLatest({ shown, onPress }: { shown: boolean; onPress: () => void }) {
  if (!shown) return null
  const press = () => {
    void Haptics.selectionAsync()
    onPress()
  }
  const button = (
    <Pressable
      onPress={press}
      accessibilityRole="button"
      accessibilityLabel={t('Latest')}
      hitSlop={8}
      className="flex-1 items-center justify-center rounded-full active:opacity-60"
    >
      <Icon sf="arrow.down" md="arrow-downward" size={16} weight="semibold" />
    </Pressable>
  )
  return (
    // Over the composer, not part of its height: the list's end stays where it is.
    <View pointerEvents="box-none" className="absolute inset-x-0 items-center" style={{ top: -SIZE - 10 }}>
      <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)}>
        {isLiquidGlassAvailable() ? (
          <GlassView isInteractive style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2 }}>
            {button}
          </GlassView>
        ) : (
          <View
            className="rounded-full border border-border bg-card"
            style={{
              width: SIZE,
              height: SIZE,
              shadowColor: '#000',
              shadowOpacity: 0.15,
              shadowRadius: 8,
              shadowOffset: { width: 0, height: 2 },
              elevation: 4,
            }}
          >
            {button}
          </View>
        )}
      </Animated.View>
    </View>
  )
}
