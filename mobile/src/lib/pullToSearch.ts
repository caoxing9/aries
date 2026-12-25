import { useHeaderHeight } from 'expo-router/react-navigation'
import { router } from 'expo-router'
import { useRef } from 'react'
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native'

const PULL = 60

type Scroll = NativeSyntheticEvent<NativeScrollEvent>

export type SearchScope = 'chats' | 'projects'

export function usePullToSearch(scope: SearchScope) {
  const header = useHeaderHeight()
  const start = useRef(0)
  return {
    onScrollBeginDrag: (e: Scroll) => {
      start.current = e.nativeEvent.contentOffset.y
    },
    onScrollEndDrag: (e: Scroll) => {
      const y = e.nativeEvent.contentOffset.y
      if (start.current <= -header + 8 && y < start.current - PULL)
        router.push({ pathname: scope === 'projects' ? '/projects/search' : '/search', params: { scope } })
    },
  }
}
