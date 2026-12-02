// A model the list lacks, by its ID: what the agent's CLI takes
// (`claude-opus-5-5`, `gpt-5.5`), for a computer that lists none (an API
// key, a gateway, a CLI without its catalog cache).

import * as Haptics from 'expo-haptics'
import { useState } from 'react'
import { Pressable, Text, TextInput, View } from 'react-native'
import { t } from '@/lib/i18n'

export function OtherModel({ onUse }: { onUse: (id: string) => void }) {
  const [id, setId] = useState('')
  const use = () => {
    const model = id.trim()
    if (!model) return
    void Haptics.selectionAsync()
    onUse(model)
    setId('')
  }
  return (
    <View className="-mt-4 flex-row items-center gap-2 rounded-xl bg-card py-1 pr-1.5 pl-4">
      <TextInput
        value={id}
        onChangeText={setId}
        onSubmitEditing={use}
        placeholder={t('Another model, by its ID')}
        placeholderTextColorClassName="accent-faint"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="done"
        className="flex-1 py-2 font-mono text-sm text-foreground"
      />
      <Pressable
        onPress={use}
        disabled={!id.trim()}
        accessibilityRole="button"
        className={`rounded-full bg-secondary px-3 py-1.5 ${id.trim() ? 'active:opacity-60' : 'opacity-40'}`}
      >
        <Text className="text-sm font-medium text-primary">{t('Use')}</Text>
      </Pressable>
    </View>
  )
}
