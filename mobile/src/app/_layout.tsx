// The app: the pairing screen until a computer is paired, then the tabs
// with the conversation and what it opens pushed over them.

import 'react-native-get-random-values'
import '../../global.css'

import { Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import * as SplashScreen from 'expo-splash-screen'
import { useEffect } from 'react'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { NoticeView } from '@/components/NoticeView'
import { startApp } from '@/lib/app'
import { loadSettings, onPushPrefs, pushPrefs } from '@/features/settings/store'
import { loadHosts, useHosts } from '@/lib/hosts'
import { loadPictures } from '@/lib/pictures'
import { register, setPushPrefs, startPush } from '@/lib/push'
import { setLang, t, useZh } from '@/lib/i18n'

void SplashScreen.preventAutoHideAsync()
setLang('auto')

let started = false

export const unstable_settings = { anchor: '(tabs)' }

export default function RootLayout() {
  const ready = useHosts((s) => s.ready)
  useZh()
  useEffect(() => {
    // The person's settings (language, theme) before anything shows; then the computers.
    void Promise.all([loadSettings(), loadHosts()]).then(() => {
      loadPictures()
      setPushPrefs(pushPrefs)
      onPushPrefs(() => void register())
      if (!started) {
        started = true
        startApp()
        void startPush()
      }
      void SplashScreen.hideAsync()
    })
  }, [])
  if (!ready) return null
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <Stack screenOptions={{ headerBackButtonDisplayMode: 'minimal' }}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="connect" options={{ headerShown: false, animation: 'fade' }} />
          <Stack.Screen name="chat/[agentId]" options={{ title: '' }} />
          <Stack.Screen name="pair" options={{ presentation: 'formSheet', title: t('Pair a computer'), sheetAllowedDetents: [0.6, 1], headerShown: true }} />
          <Stack.Screen name="scan" options={{ presentation: 'fullScreenModal', headerShown: false }} />
          <Stack.Screen name="tool" options={{ presentation: 'formSheet', sheetAllowedDetents: [0.6, 1], headerShown: true, title: '' }} />
          <Stack.Screen name="agent-options" options={{ presentation: 'formSheet', sheetAllowedDetents: [0.6, 1], headerShown: true, title: t('Model') }} />
          <Stack.Screen name="hosts" options={{ presentation: 'formSheet', title: t('Computers'), sheetAllowedDetents: [0.5, 1], headerShown: true }} />
          <Stack.Screen name="background" options={{ presentation: 'formSheet', title: t('Background work'), sheetAllowedDetents: [0.5, 1], headerShown: true }} />
        </Stack>
        <NoticeView />
        <StatusBar style="auto" />
      </KeyboardProvider>
    </GestureHandlerRootView>
  )
}
