// The GitHub pages' pieces: a segmented control, a chip, a person (their
// picture and login), a message, and a pull request's state mark.

import { Image } from 'expo-image'
import { Platform, Pressable, Text, View } from 'react-native'
import { t } from '@/lib/i18n'

// The chosen segment stands a little off the track. Android draws no shadow from iOS's shadow props: its
// own elevation, the lowest step.
const LIFT =
  Platform.OS === 'android'
    ? { elevation: 1 }
    : { shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 3, shadowOffset: { width: 0, height: 1 } }

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; badge?: React.ReactNode }[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <View className="flex-row rounded-[10px] bg-secondary p-0.5">
      {options.map((o) => {
        const on = o.value === value
        return (
          <Pressable
            key={o.value}
            onPress={() => onChange(o.value)}
            className={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-1.5 ${on ? 'bg-card' : 'active:opacity-60'}`}
            style={on ? LIFT : undefined}
          >
            <Text
              className={`text-[13px] ${on ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground'}`}
              numberOfLines={1}
            >
              {o.label}
            </Text>
            {o.badge}
          </Pressable>
        )
      })}
    </View>
  )
}

export type Tone = 'success' | 'destructive' | 'warning' | 'muted-foreground' | 'primary' | 'faint'

const TEXT: Record<Tone, string> = {
  success: 'text-success',
  destructive: 'text-destructive',
  warning: 'text-warning',
  'muted-foreground': 'text-muted-foreground',
  primary: 'text-primary',
  faint: 'text-faint',
}

export const textTone = (tone: Tone): string => TEXT[tone]

export function Chip({ label, tone = 'muted-foreground' }: { label: string; tone?: Tone }) {
  return (
    <View className="rounded-full bg-secondary px-2 py-0.5">
      <Text className={`text-[11px] font-medium ${TEXT[tone]}`} numberOfLines={1}>
        {label}
      </Text>
    </View>
  )
}

export function Person({ login, size = 18 }: { login: string; size?: number }) {
  return (
    <View className="flex-row items-center gap-1.5">
      <Image
        source={{ uri: `https://github.com/${encodeURIComponent(login)}.png?size=${size * 3}` }}
        style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: 'rgba(128,128,128,0.15)' }}
        cachePolicy="memory-disk"
      />
      <Text className="text-sm text-muted-foreground" numberOfLines={1}>
        {login}
      </Text>
    </View>
  )
}

export function Message({ text, tone }: { text: string; tone?: Tone }) {
  return (
    <View className="items-center px-8 py-10">
      <Text className={`text-center text-sm ${tone ? TEXT[tone] : 'text-muted-foreground'}`}>{text}</Text>
    </View>
  )
}

/** A pull request's state: its icon, tone and word. */
export function stateMark(state: string, draft: boolean): { sf: string; md: string; tone: Tone; word: string } {
  switch (state.toLowerCase()) {
    case 'merged':
      return { sf: 'arrow.triangle.merge', md: 'call-merge', tone: 'primary', word: t('Merged') }
    case 'closed':
      return { sf: 'xmark.circle', md: 'highlight-off', tone: 'destructive', word: t('Closed') }
    default:
      return draft
        ? { sf: 'circle.dashed', md: 'radio-button-unchecked', tone: 'muted-foreground', word: t('Draft') }
        : { sf: 'arrow.triangle.pull', md: 'merge-type', tone: 'success', word: t('Open') }
  }
}
