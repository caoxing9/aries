// The notice of the moment, over the top of the app.

import * as Haptics from '@/lib/haptics'
import { Pressable, Text, View } from 'react-native'
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { dismiss, useNotice } from '@/lib/notice'

export function NoticeView() {
  const notice = useNotice((s) => s.notice)
  const insets = useSafeAreaInsets()
  return (
    // Keep outer container mounted so Animated.View's `exiting` FadeOutUp actually plays.
    <View
      pointerEvents={notice?.action ? 'box-none' : 'none'}
      className="absolute inset-x-0 items-center"
      style={{ top: insets.top + 6 }}
    >
      {notice && (
        <Animated.View
          key={notice.id}
          entering={FadeInUp.duration(180)}
          exiting={FadeOutUp.duration(160)}
          className="mx-6 max-w-[420px] flex-row items-center gap-3 rounded-full border border-border bg-card py-2.5 pr-2 pl-4 shadow-md"
        >
          <Text
            className={`shrink text-sm ${notice.tone === 'error' ? 'text-destructive' : 'text-foreground'} ${notice.action ? '' : 'pr-2'}`}
            numberOfLines={3}
          >
            {notice.message}
          </Text>
          {notice.action && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                notice.action!.run()
                dismiss()
              }}
              hitSlop={8}
              accessibilityRole="button"
              className="rounded-full bg-secondary px-3 py-1 active:opacity-60"
            >
              <Text className="text-sm font-semibold text-primary">{notice.action.label}</Text>
            </Pressable>
          )}
        </Animated.View>
      )}
    </View>
  )
}
