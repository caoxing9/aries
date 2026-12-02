// The app: the pairing screen until a computer is paired, then the tabs
// with the conversation and what it opens pushed over them.

import 'react-native-get-random-values'
import '../../global.css'

import { Stack, ThemeProvider } from 'expo-router'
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
import { useColors, useNavigationTheme } from '@/lib/theme'

void SplashScreen.preventAutoHideAsync()
setLang('auto')

let started = false

export const unstable_settings = { anchor: '(tabs)' }

/** The screens drawn on a grouped list's backdrop: their header in the same colour, no band between. */
const GROUPED = new Set([
  'add-project',
  'changes/[workspaceId]',
  'inbox',
  'files/[workspaceId]',
  'hosts',
  'agent-options',
  'feedback',
  'new-options',
])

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
  const theme = useNavigationTheme()
  const c = useColors()
  if (!ready) return null
  const sheet = { presentation: 'formSheet', headerShown: true, sheetGrabberVisible: true } as const
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeProvider value={theme}>
          <Stack
            screenOptions={({ route }) => {
              const bg = GROUPED.has(route.name) ? c.grouped : c.background
              return {
                headerBackButtonDisplayMode: 'minimal',
                headerShadowVisible: false,
                headerTintColor: c.primary,
                headerTitleStyle: { color: c.foreground, fontSize: 17, fontWeight: '600' },
                headerStyle: { backgroundColor: bg },
                contentStyle: { backgroundColor: bg },
                // The status bar is each screen's on iOS (view-controller based): dark text on the light theme.
                statusBarStyle: theme.dark ? 'light' : 'dark',
              }
            }}
          >
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
            <Stack.Screen name="connect" options={{ headerShown: false, animation: 'fade' }} />
            <Stack.Screen name="chat/[agentId]" options={{ title: '' }} />
            <Stack.Screen
              name="pair"
              options={{ ...sheet, title: t('Pair a computer'), sheetAllowedDetents: [0.6, 1] }}
            />
            <Stack.Screen name="scan" options={{ presentation: 'fullScreenModal', headerShown: false }} />
            <Stack.Screen name="tool" options={{ ...sheet, sheetAllowedDetents: [0.6, 1], title: '' }} />
            <Stack.Screen
              name="agent-options"
              options={{ ...sheet, sheetAllowedDetents: [0.6, 1], title: t('Model') }}
            />
            <Stack.Screen name="new-options" options={{ ...sheet, sheetAllowedDetents: [0.6, 1], title: t('Model') }} />
            <Stack.Screen
              name="hosts"
              options={{ ...sheet, headerShown: false, title: t('Computers'), sheetAllowedDetents: 'fitToContents' }}
            />
            <Stack.Screen name="feedback" options={{ ...sheet, title: t('Report an issue') }} />
            <Stack.Screen
              name="background"
              options={{ ...sheet, title: t('Background work'), sheetAllowedDetents: [0.5, 1] }}
            />
          </Stack>
        </ThemeProvider>
        <NoticeView />
        {/* The app's look, not the device's: a light theme on a phone in dark mode wants dark text up there. */}
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
      </KeyboardProvider>
    </GestureHandlerRootView>
  )
}
