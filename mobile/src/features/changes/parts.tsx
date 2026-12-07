// What the changes, files and GitHub pages share: a header button, a
// header's title over its subtitle, a page's note (empty, failed), and
// the pull-to-refresh spinner's colours.

import { Platform, Pressable, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { useColors } from '@/lib/theme'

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
  // Android's header puts its title at the start, after Back, so the two lines line up there too.
  return (
    <View className={Platform.OS === 'android' ? 'items-start' : 'items-center'} style={{ maxWidth: 240 }}>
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

/**
 * Android's pull-to-refresh spinner is a disc of its own, white with a
 * blue arrow unless told otherwise: the theme's card and accent instead.
 * iOS's spinner takes the page's tint, so it gets nothing.
 */
export function useRefreshColors(): { colors?: string[]; progressBackgroundColor?: string } {
  const c = useColors()
  return Platform.OS === 'android' ? { colors: [c.primary], progressBackgroundColor: c.card } : {}
}
