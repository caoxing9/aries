import { NavigationContext } from 'expo-router/react-navigation'
import { useContext, useEffect, useState } from 'react'

export function useScreenFocused(): boolean {
  const navigation = useContext(NavigationContext)
  const [focused, setFocused] = useState(() =>
    navigation && typeof navigation.isFocused === 'function' ? navigation.isFocused() : true,
  )
  useEffect(() => {
    if (!navigation || typeof navigation.addListener !== 'function' || typeof navigation.isFocused !== 'function') {
      setFocused(true)
      return
    }
    setFocused(navigation.isFocused())
    const offFocus = navigation.addListener('focus', () => setFocused(true))
    const offBlur = navigation.addListener('blur', () => setFocused(false))
    return () => {
      offFocus()
      offBlur()
    }
  }, [navigation])
  return focused
}
