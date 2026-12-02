// iOS's search field: a magnifier and the words on a light fill.

import { TextInput, View } from 'react-native'
import { Icon } from '@/components/Icon'

export function SearchField({
  value,
  onChange,
  placeholder,
  autoFocus,
}: {
  value: string
  onChange: (v: string) => void
  placeholder: string
  autoFocus?: boolean
}) {
  return (
    <View className="mx-4 mb-2 flex-row items-center gap-1.5 rounded-xl bg-secondary px-2.5">
      <Icon sf="magnifyingglass" md="search" size={16} color="muted-foreground" />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColorClassName="accent-faint"
        className="h-10 flex-1 text-base text-foreground"
        clearButtonMode="while-editing"
        autoCorrect={false}
        autoCapitalize="none"
        autoFocus={autoFocus}
        returnKeyType="search"
      />
    </View>
  )
}
