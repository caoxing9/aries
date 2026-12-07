// iOS's search field: a magnifier and the words on a light fill.

import { Platform, Pressable, TextInput, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { t } from '@/lib/i18n'

const ANDROID = Platform.OS === 'android'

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
        // Android pads a field top and bottom of its own: in the 40pt here that cut the words off.
        className={`h-10 flex-1 text-base text-foreground ${ANDROID ? 'py-0' : ''}`}
        clearButtonMode="while-editing"
        autoCorrect={false}
        autoCapitalize="none"
        autoFocus={autoFocus}
        returnKeyType="search"
      />
      {/* Android has no clear button of the field's own (clearButtonMode is iOS's): one drawn here. */}
      {ANDROID && !!value && (
        <Pressable
          onPress={() => onChange('')}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('Clear')}
          className="active:opacity-60"
        >
          <Icon sf="xmark.circle.fill" md="cancel" size={16} color="muted-foreground" />
        </Pressable>
      )}
    </View>
  )
}
