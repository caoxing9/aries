// The computer in use, how it is reached and how well (`LinkDot`); pressed,
// the sheet that switches computers. On iOS 26 a Liquid Glass capsule of its
// own, apart from the bar's buttons; elsewhere a fill of its own.

import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import { router } from 'expo-router'
import { Platform, Pressable, Text } from 'react-native'
import { allShown, currentHost, useHosts } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'
import { useLink } from '@/lib/link'
import { Icon } from './Icon'
import { LinkDot } from './LinkDot'

const GLASS = Platform.OS === 'ios' && isLiquidGlassAvailable()

/**
 * `ownGlass`: off the bar's shared glass (iOS 26), on a capsule of its own the height of the bar's.
 * `chats`: over the conversations, which may be every computer's: it says so, and its sheet offers it.
 */
export function HostChip({ ownGlass = false, chats = false }: { ownGlass?: boolean; chats?: boolean }) {
  useZh()
  const link = useLink()
  useHosts((s) => s.current)
  const all = useHosts(allShown) && chats
  const host = currentHost()
  const name = all ? t('All computers') : (host?.name ?? '')
  const via = !all && link.conn.status === 'open' ? link.conn.via : undefined
  const chip = (
    <Pressable
      onPress={() => router.push(chats ? { pathname: '/hosts', params: { chats: '1' } } : '/hosts')}
      className={`max-w-[200px] flex-row items-center gap-1.5 rounded-full px-3 py-1.5 active:opacity-70 ${GLASS ? '' : 'bg-secondary'}`}
      accessibilityRole="button"
      accessibilityLabel={
        all ? name : `${name}, ${link.label}${link.latencyMs !== undefined ? `, ${link.latencyMs} ms` : ''}`
      }
    >
      {all ? <Icon sf="desktopcomputer" md="computer" size={13} color="muted-foreground" /> : <LinkDot link={link} />}
      <Text className="shrink text-sm font-medium text-foreground" numberOfLines={1}>
        {name}
      </Text>
      {via === 'lan' && <Icon sf="wifi" md="wifi" size={12} color="muted-foreground" />}
      {via === 'p2p' && <Icon sf="point.3.connected.trianglepath.dotted" md="hub" size={12} color="muted-foreground" />}
      {via === 'relay' && <Icon sf="icloud" md="cloud" size={12} color="muted-foreground" />}
    </Pressable>
  )
  if (!(ownGlass && GLASS)) return chip
  return (
    <GlassView isInteractive style={{ height: 44, borderRadius: 22, justifyContent: 'center', paddingHorizontal: 4 }}>
      {chip}
    </GlassView>
  )
}
