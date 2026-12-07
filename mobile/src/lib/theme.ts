// The theme's colours for what Uniwind's classes don't reach: the native
// headers, sheets, back buttons and tab bar, drawn by React Navigation and
// the system from its own theme.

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
/** A colour the theme does not set (not a string), in the memo's key. */
const MISSING = '\u0000'

/** The theme's colours by name (`primary`, `grouped`…), as the current light or dark look has them. */
export function useColors(): Record<(typeof NAMES)[number], string> {
  const values = useCSSVariable(VARS)
  // A new array each render: the same colours, the same key, the same object.
  const key = values.map((v) => (typeof v === 'string' ? v : MISSING)).join('|')
  return useMemo(() => {
    const parts = key.split('|')
    return Object.fromEntries(
      NAMES.map((n, i) => [n, parts[i] === undefined || parts[i] === MISSING ? '#888888' : parts[i]]),
    )
  }, [key]) as Record<(typeof NAMES)[number], string>
}

/** React Navigation's theme in Aries's colours: a header's title in the text colour, its buttons in clay. */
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
