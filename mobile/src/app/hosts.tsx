// The computers paired: the one in use checked, another to switch to;
// pairing another, renaming this one, forgetting it.

import { router } from 'expo-router'
import { Alert, Platform, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { Row, Section } from '@/features/settings/ui'
import { useApp } from '@/lib/app'
import { currentHost, removeHost, renameHost, switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { forgetPushes } from '@/lib/push'

const COMPUTER = { sf: 'desktopcomputer', md: 'computer' } as const

export default function Hosts() {
  useZh()
  const hosts = useHosts((s) => s.hosts)
  const current = useHosts((s) => s.current)
  const conn = useApp((s) => s.conn)
  const host = currentHost()
  // How the one in use is reached, under its name (not a caption over the list that repeats it).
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
  const rename = () => {
    if (!host) return
    if (Platform.OS === 'ios')
      Alert.prompt(t('Rename this computer'), undefined, (name) => renameHost(host.id, name), 'plain-text', host.name)
    else notify('Renaming is not available on Android yet')
  }
  const forget = () => {
    if (!host) return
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
  return (
    // Its own title, not the navigation bar's: a sheet as tall as what it holds, the bar would sit over its first card.
    <View className="bg-grouped pt-6 pb-2">
      <Text className="pb-4 text-center text-[17px] font-semibold text-foreground" accessibilityRole="header">
        {t('Computers')}
      </Text>
      <Section>
        {hosts.map((h) =>
          h.id === current ? (
            <Row key={h.id} title={h.name} hint={how} icon={COMPUTER} onPress={() => router.back()}>
              <Icon sf="checkmark" md="check" size={16} color="primary" weight="semibold" />
            </Row>
          ) : (
            <Row
              key={h.id}
              title={h.name}
              icon={COMPUTER}
              onPress={() => {
                switchHost(h.id)
                router.back()
              }}
            />
          ),
        )}
      </Section>
      <Section>
        <Row
          title={t('Pair another computer')}
          icon={{ sf: 'plus', md: 'add' }}
          onPress={() => {
            router.back()
            switchHost(null)
          }}
        />
        {host && <Row title={t('Rename this computer')} icon={{ sf: 'pencil', md: 'edit' }} onPress={rename} />}
        {host && <Row danger title={t('Forget this computer')} icon={{ sf: 'trash', md: 'delete' }} onPress={forget} />}
      </Section>
    </View>
  )
}
