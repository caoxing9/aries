// With no computer paired: how to pair one. Scan the QR code the Mac app
// shows (Settings › Pair a device), paste its pairing link, or give an
// address; the computers paired before are below.

import { Redirect, router } from 'expo-router'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Constants from 'expo-constants'
import { Icon, type IconProps } from '@/components/Icon'
import { Nearby } from '@/features/pairing/Nearby'
import { switchHost, useHosts } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'

function Action({ icon, label, primary, onPress }: { icon: Pick<IconProps, 'sf' | 'md'>; label: string; primary?: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      className={`h-12 flex-row items-center justify-center gap-2 rounded-full active:opacity-80 ${primary ? 'bg-primary' : 'bg-secondary'}`}
    >
      <Icon {...icon} size={17} color={primary ? 'primary-foreground' : 'foreground'} />
      <Text className={`text-base font-semibold ${primary ? 'text-primary-foreground' : 'text-foreground'}`}>{label}</Text>
    </Pressable>
  )
}

export default function Connect() {
  useZh()
  const insets = useSafeAreaInsets()
  const hosts = useHosts((s) => s.hosts)
  const paired = useHosts((s) => s.current !== null)
  if (paired) return <Redirect href="/" />
  return (
    <ScrollView className="flex-1 bg-background" contentContainerClassName="px-6" contentContainerStyle={{ paddingTop: insets.top + 64, paddingBottom: insets.bottom + 24 }}>
      <View className="items-center gap-3">
        <View className="size-16 items-center justify-center rounded-2xl bg-primary">
          <Icon sf="sparkles" md="auto-awesome" size={30} color="primary-foreground" />
        </View>
        <Text className="text-2xl font-bold text-foreground">{t('Welcome to Sophon')}</Text>
        <Text className="text-center text-sm text-muted-foreground">{t('Open Settings › Pair a device in Sophon on your computer, then scan its code.')}</Text>
      </View>
      <View className="mt-10 gap-3">
        <Action primary icon={{ sf: 'qrcode.viewfinder', md: 'qr-code-scanner' }} label={t('Scan QR code')} onPress={() => router.push('/scan')} />
        <Action icon={{ sf: 'link', md: 'link' }} label={t('Paste pairing link')} onPress={() => router.push('/pair')} />
        <Action icon={{ sf: 'network', md: 'lan' }} label={t('Direct connection')} onPress={() => router.push({ pathname: '/pair', params: { direct: '1' } })} />
      </View>
      <View className="mt-10">
        <Nearby />
      </View>
      {hosts.length > 0 && (
        <View className="mt-8 gap-2">
          <Text className="px-2 text-xs font-medium text-muted-foreground uppercase">{t('Paired before')}</Text>
          <View className="overflow-hidden rounded-xl bg-card">
            {hosts.map((h, i) => (
              <Pressable key={h.id} onPress={() => switchHost(h.id)} className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${i ? 'border-t border-border' : ''}`}>
                <Icon sf="desktopcomputer" md="computer" size={18} color="muted-foreground" />
                <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
                  {h.name}
                </Text>
                <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
              </Pressable>
            ))}
          </View>
        </View>
      )}
      <Text className="mt-10 text-center text-xs text-faint">Sophon {Constants.expoConfig?.version}</Text>
    </ScrollView>
  )
}
