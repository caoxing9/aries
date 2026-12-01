// The computers paired: the one in use checked, another to switch to;
// pairing another, renaming this one, forgetting it.

import { router } from 'expo-router'
import { Alert, Pressable, ScrollView, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { useApp } from '@/lib/app'
import { currentHost, removeHost, renameHost, switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { forgetPushes } from '@/lib/push'

function Row({ label, icon, checked, danger, onPress }: { label: string; icon?: { sf: string; md: string }; checked?: boolean; danger?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} className="flex-row items-center gap-3 px-4 py-3.5 active:bg-accent">
      {icon && <Icon sf={icon.sf as never} md={icon.md as never} size={18} color={danger ? 'destructive' : 'muted-foreground'} />}
      <Text className={`flex-1 text-base ${danger ? 'text-destructive' : 'text-foreground'}`} numberOfLines={1}>
        {label}
      </Text>
      {checked && <Icon sf="checkmark" md="check" size={16} color="primary" />}
    </Pressable>
  )
}

export default function Hosts() {
  useZh()
  const hosts = useHosts((s) => s.hosts)
  const current = useHosts((s) => s.current)
  const conn = useApp((s) => s.conn)
  const host = currentHost()
  const how =
    conn.status === 'open'
      ? conn.via === 'lan'
        ? t('Connected · over the local network')
        : conn.via === 'relay'
          ? t('Connected · through the relay')
          : t('Connected')
      : conn.status === 'connecting'
        ? t('Connecting…')
        : t('Offline')
  return (
    <ScrollView className="flex-1 bg-grouped" contentInsetAdjustmentBehavior="automatic" contentContainerClassName="gap-5 p-4">
      <Text className="px-2 text-sm text-muted-foreground">{host ? `${host.name} · ${how}` : how}</Text>
      <View className="overflow-hidden rounded-xl bg-card">
        {hosts.map((h, i) => (
          <View key={h.id} className={i ? 'border-t border-border' : ''}>
            <Row
              label={h.name}
              icon={{ sf: 'desktopcomputer', md: 'computer' }}
              checked={h.id === current}
              onPress={() => {
                switchHost(h.id)
                router.back()
              }}
            />
          </View>
        ))}
      </View>
      <View className="overflow-hidden rounded-xl bg-card">
        <Row
          label={t('Pair another computer')}
          icon={{ sf: 'plus', md: 'add' }}
          onPress={() => {
            router.back()
            switchHost(null)
          }}
        />
        {host && (
          <View className="border-t border-border">
            <Row
              label={t('Rename this computer')}
              icon={{ sf: 'pencil', md: 'edit' }}
              onPress={() => Alert.prompt(t('Rename this computer'), undefined, (name) => renameHost(host.id, name), 'plain-text', host.name)}
            />
          </View>
        )}
        {host && (
          <View className="border-t border-border">
            <Row
              danger
              label={t('Forget this computer')}
              icon={{ sf: 'trash', md: 'delete' }}
              onPress={() =>
                Alert.alert(tf('Forget {}?', host.name), t('Pair it again to use it from this phone.'), [
                  { text: t('Cancel'), style: 'cancel' },
                  {
                    text: t('Forget'),
                    style: 'destructive',
                    onPress: () => {
                      forgetPushes(host)
                      removeHost(host.id)
                      router.back()
                    },
                  },
                ])
              }
            />
          </View>
        )}
      </View>
    </ScrollView>
  )
}
