// A tab's large title, with what goes on its right (the host chip).

import { Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

export function LargeHeader({ title, trailing }: { title: string; trailing?: React.ReactNode }) {
  const insets = useSafeAreaInsets()
  return (
    <View className="flex-row items-center gap-3 px-5 pb-3" style={{ paddingTop: insets.top + 8 }}>
      <Text className="flex-1 text-[30px] leading-9 font-bold text-foreground" numberOfLines={1}>
        {title}
      </Text>
      {trailing}
    </View>
  )
}
