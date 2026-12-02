// What the changes, files and GitHub pages share: a header button, a
// header's title over its subtitle, and a page's note (empty, failed).

import { Pressable, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'

export function HeaderButton({
  sf,
  md,
  label,
  onPress,
  disabled,
}: {
  sf: string
  md: string
  label: string
  onPress: () => void
  disabled?: boolean
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      hitSlop={8}
      className={`px-1.5 ${disabled ? 'opacity-40' : 'active:opacity-50'}`}
    >
      <Icon sf={sf as never} md={md as never} size={20} color="primary" />
    </Pressable>
  )
}

export function Note({
  icon,
  text,
  tone = 'muted-foreground',
  children,
}: {
  icon: { sf: string; md: string }
  text: string
  tone?: string
  children?: React.ReactNode
}) {
  return (
    <View className="items-center gap-3 px-8 pt-24">
      <Icon
        sf={icon.sf as never}
        md={icon.md as never}
        size={36}
        color={tone === 'destructive' ? 'destructive' : 'faint'}
      />
      <Text
        className={`text-center text-base ${tone === 'destructive' ? 'text-destructive' : 'text-muted-foreground'}`}
      >
        {text}
      </Text>
      {children}
    </View>
  )
}

export function TwoLineTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <View className="items-center" style={{ maxWidth: 240 }}>
      <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
        {title}
      </Text>
      {!!subtitle && (
        <Text className="text-xs text-muted-foreground" numberOfLines={1} ellipsizeMode="head">
          {subtitle}
        </Text>
      )}
    </View>
  )
}
