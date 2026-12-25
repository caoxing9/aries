import { router } from 'expo-router'
import { KeyboardController } from 'react-native-keyboard-controller'
import { useSidebar } from '@/lib/useLayout'

export function openBeside(id: string, pathname: string) {
  void KeyboardController.dismiss()
  useSidebar.setState({ open: false })
  const to = { pathname: '/chat/[agentId]', params: { agentId: id } } as const
  if (pathname === `/chat/${id}`) return
  if (pathname.startsWith('/chat/')) router.replace(to)
  else {
    if (router.canDismiss()) router.dismissAll()
    router.push(to)
  }
}

export type Tab = '/(tabs)/(chats)' | '/(tabs)/projects' | '/(tabs)/usage' | '/(tabs)/settings'

export function openTab(href: Tab) {
  void KeyboardController.dismiss()
  useSidebar.setState({ open: false })
  router.navigate(href)
}
