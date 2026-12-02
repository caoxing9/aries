// A titled list of choices on a grouped sheet, the one picked checked.

import * as Haptics from 'expo-haptics'
import { Pressable, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'

export function OptionSection({
  title,
  options,
  current,
  onPick,
}: {
  title: string
  options: { id: string; label: string; description?: string }[]
  current?: string
  onPick: (id: string) => void
}) {
  if (!options.length) return null
  return (
    <View className="gap-1.5">
      <Text className="px-4 text-xs font-medium text-muted-foreground uppercase">{title}</Text>
      <View className="overflow-hidden rounded-xl bg-card">
        {options.map((o, i) => (
          <Pressable
            key={o.id}
            onPress={() => {
              void Haptics.selectionAsync()
              onPick(o.id)
            }}
            className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${i ? 'border-t border-border' : ''}`}
          >
            <View className="flex-1 gap-0.5">
              <Text className="text-base text-foreground">{o.label}</Text>
              {!!o.description && (
                <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                  {o.description}
                </Text>
              )}
            </View>
            {o.id === current && <Icon sf="checkmark" md="check" size={16} color="primary" />}
          </Pressable>
        ))}
      </View>
    </View>
  )
}
