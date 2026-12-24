// The computers paired: the one in use checked, another to switch to, and,
// from the conversations, all of them in one list;
// pairing another, renaming this one, forgetting it.

import { router, useLocalSearchParams } from 'expo-router'
import { Alert, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { useStore } from 'zustand'
import type { Session } from '@aries/core/session'
import { Latency, LinkDot } from '@/components/LinkDot'
import { promptName } from '@/components/NamePrompt'
import { Row, Section } from '@/features/settings/ui'
import { useSessions } from '@/lib/app'
import { linkOf, useLink, useLinkStore } from '@/lib/link'
import { allShown, currentHost, removeHost, renameHost, showAllHosts, switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { forgetPushes } from '@/lib/push'

const COMPUTER = { sf: 'desktopcomputer', md: 'computer' } as const

export default function Hosts() {
  useZh()
  const hosts = useHosts((s) => s.hosts)
  const current = useHosts((s) => s.current)
  const { chats } = useLocalSearchParams<{ chats?: string }>()
  const all = useHosts(allShown) && !!chats
  const link = useLink()
  const host = currentHost()
  // How the one in use is reached, under its name (not a caption over the list that repeats it).
  const how = link.label
  const rename = () => {
    if (!host) return
    promptName(t('Rename this computer'), host.name, (name) => renameHost(host.id, name))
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
        {!!chats && hosts.length > 1 && (
          <Row
            key="all"
            title={t('All computers')}
            hint={t('Their conversations in one list')}
            icon={{ sf: 'square.stack.3d.up', md: 'layers' }}
            onPress={() => {
              showAllHosts(true)
              router.back()
            }}
          >
            {all && <Check />}
          </Row>
        )}
        {hosts.map((h) => {
          const inUse = h.id === current
          return (
            <Row
              key={h.id}
              title={h.name}
              hint={inUse ? how : undefined}
              icon={COMPUTER}
              onPress={() => {
                // Chosen over the conversations: its own alone.
                if (chats && hosts.length > 1) showAllHosts(false)
                if (!inUse) switchHost(h.id)
                router.back()
              }}
            >
              {inUse && link.latencyMs !== undefined && <Latency ms={link.latencyMs} />}
              {inUse ? !all && <Check /> : <Reached id={h.id} />}
            </Row>
          )
        })}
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
        {host && !all && <Row title={t('Rename this computer')} icon={{ sf: 'pencil', md: 'edit' }} onPress={rename} />}
        {host && !all && (
          <Row danger title={t('Forget this computer')} icon={{ sf: 'trash', md: 'delete' }} onPress={forget} />
        )}
      </Section>
      {/* Outside the cards: a section draws a hairline before each element it is given. */}
    </View>
  )
}

const Check = () => <Icon sf="checkmark" md="check" size={16} color="primary" weight="semibold" />

/** How a computer beside the one in use is reached, while its conversations are listed too. */
function Reached({ id }: { id: string }) {
  const session = useSessions((s) => s.sessions[id])
  return session ? <ReachedDot session={session} /> : null
}

function ReachedDot({ session }: { session: Session }) {
  const conn = useStore(session.store, (s) => s.conn)
  const online = useLinkStore((s) => s.online)
  return <LinkDot link={linkOf(conn, online, true)} />
}
