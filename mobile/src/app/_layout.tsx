// The app: the pairing screen until a computer is paired, then the tabs
// with the conversation and what it opens pushed over them; on a wide
// window (an iPad, an unfolded iPhone Duo) the conversations in a sidebar
// beside them (features/layout/Shell).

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
import { register, setPushPrefs, startPush } from '@/lib/push'
import { setLang, useZh } from '@/lib/i18n'
import { useColors, useNavigationTheme } from '@/lib/theme'

void SplashScreen.preventAutoHideAsync()
setLang('auto')

let started = false

export const unstable_settings = { anchor: '(tabs)' }

/** A bar's title: iOS's 17 pt semibold; Android's top app bar has it larger and medium (Material's title). */
const TITLE =
  Platform.OS === 'ios'
    ? ({ fontSize: 17, fontWeight: '600' } as const)
    : ({ fontSize: 20, fontWeight: '500' } as const)

/** The screens drawn on a grouped list's backdrop: their header in the same colour, no band between. */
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
  const ready = useHosts((s) => s.ready)
  useZh()
  useEffect(() => {
    // The person's settings (language, theme) before anything shows; then the computers.
    void Promise.all([loadSettings(), loadHosts()]).then(() => {
      loadPictures()
      if (!started) {
        started = true
        setPushPrefs(pushPrefs)
        onPushPrefs(() => void register())
        startApp()
        startWidgetSync()
        void startPush()
      }
      void SplashScreen.hideAsync()
    })
  }, [])
  const theme = useNavigationTheme()
  // Android's window shows through while a screen slides in or the keyboard opens: in the app's own
  // background, not the system's white (or black) behind a theme that differs from it.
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
          {/* The app's look, not the device's: a light theme on a phone in dark mode wants dark text up there. */}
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
  // A sheet from the bottom has no title: the grabber, then what it offers.
  const sheet = { presentation: 'formSheet', headerShown: false, sheetGrabberVisible: true } as const
  // Beside the sidebar a conversation takes the last one's place at once, as a split view's detail does: no
  // Back (the sidebar is the way to the others), the sidebar's button where it was.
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
          // The status bar is each screen's on iOS (view-controller based): dark text on the light theme.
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
