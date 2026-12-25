import { DarkTheme, DefaultTheme, type Theme } from 'expo-router'
import { useMemo } from 'react'
import { useUniwind, useCSSVariable } from 'uniwind'

const NAMES = [
  'background',
  'grouped',
  'card',
  'foreground',
  'muted-foreground',
  'faint',
  'border',
  'accent',
  'primary',
  'warning',
  'destructive',
] as const
const VARS = NAMES.map((n) => `--color-${n}`)
const MISSING = '\u0000'

export function useColors(): Record<(typeof NAMES)[number], string> {
  const values = useCSSVariable(VARS)
  const key = values.map((v) => (typeof v === 'string' ? v : MISSING)).join('|')
  return useMemo(() => {
    const parts = key.split('|')
    return Object.fromEntries(
      NAMES.map((n, i) => [n, parts[i] === undefined || parts[i] === MISSING ? '#888888' : parts[i]]),
    )
  }, [key]) as Record<(typeof NAMES)[number], string>
}

export function useNavigationTheme(): Theme {
  const { theme } = useUniwind()
  const c = useColors()
  const dark = theme === 'dark'
  return useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme
    return {
      ...base,
      dark,
      colors: {
        ...base.colors,
        primary: c.primary,
        background: c.background,
        card: c.background,
        text: c.foreground,
        border: c.border,
        notification: c.destructive,
      },
    }
  }, [dark, c])
}
