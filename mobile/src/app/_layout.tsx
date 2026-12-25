import 'react-native-get-random-values'
import '../../global.css'

import { Stack, ThemeProvider } from 'expo-router'
import { NamePromptHost } from '@/components/NamePrompt'
import { StatusBar } from 'expo-status-bar'
import * as SplashScreen from 'expo-splash-screen'
import * as SystemUI from 'expo-system-ui'
import { useEffect } from 'react'
import { Platform } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { NoticeView } from '@/components/NoticeView'
import { BoardPreviewModal } from '@/features/orchestration/BoardPreviewModal'
import { Shell } from '@/features/layout/Shell'
import { SidebarButton } from '@/features/layout/SidebarButton'
import { LayoutProvider, useLayout } from '@/lib/useLayout'
import { startApp } from '@/lib/app'
import { startWidgetSync } from '@/features/usage/store'
import { loadSettings, onPushPrefs, pushPrefs } from '@/features/settings/store'
import { loadHosts, useHosts } from '@/lib/hosts'
import { loadPictures } from '@/lib/pictures'
import { clearFetchedPictures } from '@/features/chat/pictures'
import { register, setPushPrefs, startPush } from '@/lib/push'
import { setLang, useZh } from '@/lib/i18n'
import { ThemeColorsProvider, useColors, useNavigationTheme } from '@/lib/theme'

void SplashScreen.preventAutoHideAsync()
setLang('auto')

const INITIAL_HYDRATE_TIMEOUT_MS = 200

let started: Promise<void> | null = null

async function waitForHydration(hydrated: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      hydrated,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const unstable_settings = { anchor: '(tabs)' }

const TITLE =
  Platform.OS === 'ios'
    ? ({ fontSize: 17, fontWeight: '600' } as const)
    : ({ fontSize: 20, fontWeight: '500' } as const)

const GROUPED = new Set([
  'add-project',
  'changes/[workspaceId]',
  'inbox',
  'decisions',
  'collab',
  'files/[workspaceId]',
  'hosts',
  'agent-options',
  'feedback',
  'new-options',
])

export default function RootLayout() {
  return (
    <ThemeColorsProvider>
      <RootContent />
    </ThemeColorsProvider>
  )
}

function RootContent() {
  const ready = useHosts((s) => s.ready)
  useZh()
  useEffect(() => {
    void Promise.all([loadSettings(), loadHosts()]).then(async () => {
      void loadPictures()
      if (!started) {
        clearFetchedPictures()
        setPushPrefs(pushPrefs)
        onPushPrefs(() => void register())
        started = startApp()
        startWidgetSync()
        void startPush()
      }
      await waitForHydration(started, INITIAL_HYDRATE_TIMEOUT_MS)
      void SplashScreen.hideAsync()
    })
  }, [])
  const theme = useNavigationTheme()
  useEffect(() => {
    if (Platform.OS === 'android') void SystemUI.setBackgroundColorAsync(theme.colors.background).catch(() => {})
  }, [theme.colors.background])
  if (!ready) return null
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <LayoutProvider>
        <KeyboardProvider>
          <ThemeProvider value={theme}>
            <Shell>
              <Screens />
            </Shell>
          </ThemeProvider>
          <NoticeView />
          <BoardPreviewModal />
          <NamePromptHost />
          <StatusBar style={theme.dark ? 'light' : 'dark'} />
        </KeyboardProvider>
      </LayoutProvider>
    </GestureHandlerRootView>
  )
}

function Screens() {
  const theme = useNavigationTheme()
  const c = useColors()
  const { mode } = useLayout()
  const sheet = { presentation: 'formSheet', headerShown: false, sheetGrabberVisible: true } as const
  const beside =
    mode === 'phone'
      ? {}
      : ({
          animation: 'none',
          headerBackVisible: false,
          gestureEnabled: false,
          headerLeft: () => <SidebarButton />,
        } as const)
  return (
    <Stack
      screenOptions={({ route }) => {
        const bg = GROUPED.has(route.name) ? c.grouped : c.background
        return {
          headerBackButtonDisplayMode: 'minimal',
          headerShadowVisible: false,
          headerTintColor: c.primary,
          headerTitleStyle: { color: c.foreground, ...TITLE },
          headerStyle: { backgroundColor: bg },
          contentStyle: { backgroundColor: bg },
          statusBarStyle: theme.dark ? 'light' : 'dark',
        }
      }}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="connect" options={{ headerShown: false, animation: 'fade' }} />
      <Stack.Screen name="chat/[agentId]" options={{ title: '', ...beside }} />
      <Stack.Screen name="pair" options={{ ...sheet, sheetAllowedDetents: [0.6, 1] }} />
      <Stack.Screen name="scan" options={{ presentation: 'fullScreenModal', headerShown: false }} />
      <Stack.Screen name="tool" options={{ ...sheet, sheetAllowedDetents: [0.6, 1] }} />
      <Stack.Screen name="agent-options" options={{ ...sheet, sheetAllowedDetents: [0.6, 1] }} />
      <Stack.Screen name="new-options" options={{ ...sheet, sheetAllowedDetents: [0.6, 1] }} />
      <Stack.Screen name="hosts" options={{ ...sheet, sheetAllowedDetents: 'fitToContents' }} />
      <Stack.Screen name="feedback" options={sheet} />
      <Stack.Screen name="background" options={{ ...sheet, sheetAllowedDetents: [0.5, 1] }} />
      <Stack.Screen name="decisions" />
      <Stack.Screen name="worker" />
      <Stack.Screen name="collab" options={{ ...sheet, sheetAllowedDetents: [0.55, 1] }} />
    </Stack>
  )
}
