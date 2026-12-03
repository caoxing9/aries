// A pull on a list at its top opens the search over it (`/search` in the tab's
// own stack, so its tab bar stays): the field at the top with the keyboard up,
// the results under it; closed, the list is as it was. The list itself has
// no search field taking room under its title. Android, whose lists do not
// pull past their top, keeps the field in its bar.

import { useHeaderHeight } from 'expo-router/react-navigation'
import { router } from 'expo-router'
import { useRef } from 'react'
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native'

/** How far past its top the list is pulled for the search to open. */
const PULL = 60

type Scroll = NativeSyntheticEvent<NativeScrollEvent>

/** What `/search` looks through: the conversations, or the projects and their workspaces. */
export type SearchScope = 'chats' | 'projects'

/** Onto the list (the screen's first view, inset past the bar by the system). */
export function usePullToSearch(scope: SearchScope) {
  const header = useHeaderHeight()
  const start = useRef(0)
  return {
    onScrollBeginDrag: (e: Scroll) => {
      start.current = e.nativeEvent.contentOffset.y
    },
    onScrollEndDrag: (e: Scroll) => {
      const y = e.nativeEvent.contentOffset.y
      // At the top as the pull began (the bar's height above it), then pulled well past it.
      if (start.current <= -header + 8 && y < start.current - PULL)
        router.push({ pathname: scope === 'projects' ? '/projects/search' : '/search', params: { scope } })
    },
  }
}
