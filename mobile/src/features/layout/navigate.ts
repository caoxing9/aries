// Opening a conversation from the sidebar: in the content's place, not over
// it, so conversations do not pile up behind each other.

import { router } from 'expo-router'
import { KeyboardController } from 'react-native-keyboard-controller'
import { useSidebar } from '@/lib/useLayout'

/** `pathname`: what the content shows now (expo-router's). */
export function openBeside(id: string, pathname: string) {
  void KeyboardController.dismiss()
  useSidebar.setState({ open: false })
  const to = { pathname: '/chat/[agentId]', params: { agentId: id } } as const
  if (pathname === `/chat/${id}`) return
  // A conversation alone over the tabs: this one in its place.
  if (pathname.startsWith('/chat/')) router.replace(to)
  else {
    // What was opened from it (its files, a diff…) goes with it.
    if (router.canDismiss()) router.dismissAll()
    router.push(to)
  }
}

export type Tab = '/(tabs)/(chats)' | '/(tabs)/projects' | '/(tabs)/usage' | '/(tabs)/settings'

/** One of the tabs, back down to it (as the composer's /usage does): what was over them goes. */
export function openTab(href: Tab) {
  void KeyboardController.dismiss()
  useSidebar.setState({ open: false })
  router.navigate(href)
}
