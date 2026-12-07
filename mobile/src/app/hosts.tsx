// The computers paired: the one in use checked, another to switch to;
// pairing another, renaming this one, forgetting it.

import { router } from 'expo-router'
import { Alert, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { Latency } from '@/components/LinkDot'
import { useNamePrompt } from '@/features/settings/prompt'
import { Row, Section } from '@/features/settings/ui'
import { useLink } from '@/lib/link'
import { currentHost, removeHost, renameHost, switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { forgetPushes } from '@/lib/push'

const COMPUTER = { sf: 'desktopcomputer', md: 'computer' } as const

export default function Hosts() {
  useZh()
  const hosts = useHosts((s) => s.hosts)
  const current = useHosts((s) => s.current)
  const link = useLink()
  const host = currentHost()
  // How the one in use is reached, under its name (not a caption over the list that repeats it).
  const how = link.label
  const prompt = useNamePrompt()
  const rename = () => {
    if (!host) return
    prompt.ask({ title: t('Rename this computer'), value: host.name, onSave: (name) => renameHost(host.id, name) })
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
    // A menu: no title, only room for the grabber over the first card.
    <View className="bg-grouped pt-6 pb-2">
      <Section>
        {hosts.map((h) =>
          h.id === current ? (
            <Row key={h.id} title={h.name} hint={how} icon={COMPUTER} onPress={() => router.back()}>
              {link.latencyMs !== undefined && <Latency ms={link.latencyMs} />}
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
      {/* Outside the cards: a section draws a hairline before each element it is given. */}
      {prompt.dialog}
    </View>
  )
}
