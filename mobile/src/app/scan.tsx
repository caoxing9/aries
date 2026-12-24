// Scanning the pairing QR code the computer shows (Settings › Pair a
// device): the back camera behind a frame; a Aries code pairs at once.

import { CameraView, useCameraPermissions } from 'expo-camera'
import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { AppState, Linking, Platform, Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { parsePairingLink } from '@aries/bridge/links'
import { Icon } from '@/components/Icon'
import { addHost } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'

export default function Scan() {
  useZh()
  const insets = useSafeAreaInsets()
  const [permission, ask, check] = useCameraPermissions()
  // Back from the system's settings with the camera allowed: asked again, so the camera shows. iOS restarts the
  // app when a permission changes there; Android keeps it running, and the screen said no until it was reopened.
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void check()
    })
    return () => sub.remove()
  }, [check])
  const [wrong, setWrong] = useState(false)
  const done = useRef(false)
  const onScan = (value: string) => {
    if (done.current) return
    // One that opens only a computer's agents is for another computer's folders.
    if (parsePairingLink(value.trim())?.use !== 'all') {
      setWrong(true)
      return
    }
    done.current = true
    addHost(value.trim())
    notify('Paired')
    router.dismissAll()
  }
  const close = (
    <Pressable
      onPress={() => router.back()}
      className="absolute left-4 size-11 items-center justify-center rounded-full bg-black/40"
      style={{ top: insets.top + 8 }}
    >
      <Icon sf="xmark" md="close" size={18} color="#ffffff" />
    </Pressable>
  )
  if (!permission) return <View className="flex-1 bg-black" />
  if (!permission.granted) {
    return (
      <View className="flex-1 items-center justify-center gap-4 bg-background px-8">
        <Icon sf="camera" md="photo-camera" size={36} color="muted-foreground" />
        <Text className="text-center text-base text-foreground">
          {t('Aries needs the camera to scan the pairing code.')}
        </Text>
        <Pressable
          onPress={() => (permission.canAskAgain ? void ask() : void Linking.openSettings())}
          className="rounded-full bg-primary px-5 py-3 active:opacity-80"
        >
          <Text className="text-base font-semibold text-primary-foreground">
            {permission.canAskAgain ? t('Allow camera') : t('Open Settings')}
          </Text>
        </Pressable>
        {close}
      </View>
    )
  }
  return (
    <View className="flex-1 bg-black">
      <CameraView
        style={{ flex: 1 }}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={(r) => onScan(r.data)}
      />
      <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
        <View className="size-[260px] rounded-3xl border-2 border-primary" />
        <Text className="mt-6 px-10 text-center text-sm text-white">
          {wrong ? t("That isn't a Aries pairing code") : t('Point the camera at the code on your computer')}
        </Text>
      </View>
      {close}
    </View>
  )
}
