// The notice of the moment, over the top of the app.

import { Text, View } from 'react-native'
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useNotice } from '@/lib/notice'

export function NoticeView() {
  const notice = useNotice((s) => s.notice)
  const insets = useSafeAreaInsets()
  if (!notice) return null
  return (
    <View pointerEvents="none" className="absolute inset-x-0 items-center" style={{ top: insets.top + 6 }}>
      <Animated.View
        key={notice.id}
        entering={FadeInUp.duration(180)}
        exiting={FadeOutUp.duration(160)}
        className="mx-6 max-w-[420px] rounded-full bg-card px-4 py-2.5 shadow-md"
      >
        <Text className={notice.tone === 'error' ? 'text-sm text-destructive' : 'text-sm text-foreground'} numberOfLines={3}>
          {notice.message}
        </Text>
      </Animated.View>
    </View>
  )
}
