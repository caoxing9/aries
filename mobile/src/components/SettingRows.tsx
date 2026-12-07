// A run's settings as rows, one a setting: its name, then what is picked
// in a field; a tap opens the setting's choices under it, one open at a
// time, so the whole sheet stays in view (after Lody's 运行设置).

import * as Haptics from '@/lib/haptics'
import { type ReactNode, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'

export interface SettingOption {
  id: string
  label: string
  description?: string
}

export interface Setting {
  key: string
  title: string
  options: SettingOption[]
  current?: string
  /** What the field shows when `current` is none of `options` (a model typed by its ID). */
  value?: string
  onPick: (id: string) => void
  /** Under the choices, given what closes them: a model the list lacks, by its ID. */
  footer?: (close: () => void) => ReactNode
}

export function SettingRows({ settings }: { settings: Setting[] }) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <View className="gap-3">
      {settings.map((s) => (
        <Row
          key={s.key}
          setting={s}
          open={open === s.key}
          onToggle={() => setOpen((o) => (o === s.key ? null : s.key))}
          onPicked={() => setOpen(null)}
        />
      ))}
    </View>
  )
}

function Row({
  setting: s,
  open,
  onToggle,
  onPicked,
}: {
  setting: Setting
  open: boolean
  onToggle: () => void
  onPicked: () => void
}) {
  const picked = s.options.find((o) => o.id === s.current)
  const value = picked?.label ?? s.value ?? s.current ?? ''
  // One choice and nothing to type: nothing to pick, the row only says what it is.
  const fixed = s.options.length < 2 && !s.footer
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-3 rounded-2xl bg-card py-2 pr-2 pl-4">
        <Text className="w-16 text-sm font-medium text-muted-foreground">{s.title}</Text>
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            onToggle()
          }}
          disabled={fixed}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`${s.title}: ${value}`}
          className={`flex-1 flex-row items-center gap-2 rounded-xl border px-3 py-2.5 ${
            open ? 'border-primary/40 bg-accent' : 'border-transparent bg-secondary'
          } ${fixed ? '' : 'active:opacity-70'}`}
        >
          <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
            {value}
          </Text>
          {!fixed && (
            <Icon
              sf={open ? 'chevron.up' : 'chevron.down'}
              md={open ? 'expand-less' : 'expand-more'}
              size={12}
              color="muted-foreground"
              weight="semibold"
            />
          )}
        </Pressable>
      </View>
      {open && (
        <View className="overflow-hidden rounded-2xl bg-card">
          {s.options.map((o, i) => (
            <Pressable
              key={o.id}
              onPress={() => {
                void Haptics.selectionAsync()
                s.onPick(o.id)
                onPicked()
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: o.id === s.current }}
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
              {o.id === s.current && <Icon sf="checkmark" md="check" size={16} color="primary" />}
            </Pressable>
          ))}
          {s.footer && <View className={s.options.length ? 'border-t border-border' : ''}>{s.footer(onPicked)}</View>}
        </View>
      )}
    </View>
  )
}
