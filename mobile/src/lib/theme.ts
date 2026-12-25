import { DarkTheme, DefaultTheme, type Theme } from 'expo-router'
import { createContext, createElement, type ReactNode, useContext, useMemo } from 'react'
import { useCSSVariable, useUniwind } from 'uniwind'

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
  'primary-foreground',
  'secondary',
  'muted',
  'input',
  'bubble',
  'success',
  'warning',
  'destructive',
] as const

export type ThemeColorName = (typeof NAMES)[number]
export type ThemeColors = Record<ThemeColorName, string>

interface ThemeSnapshot {
  colors: ThemeColors
  dark: boolean
}

const VARS = NAMES.map((n) => `--color-${n}`)
const MISSING = '\u0000'

const FALLBACK_COLORS: ThemeColors = {
  background: '#faf9f5',
  grouped: '#f3f1ea',
  card: '#fdfcf9',
  foreground: '#1f1e1d',
  'muted-foreground': '#6b6960',
  faint: '#7d7a71',
  border: '#e6e3d9',
  accent: '#e8e6dc',
  primary: '#c96442',
  'primary-foreground': '#ffffff',
  secondary: '#f0eee6',
  muted: '#f0eee6',
  input: '#e6e3d9',
  bubble: '#f0eee6',
  success: '#3f8a5a',
  warning: '#b7791f',
  destructive: '#b53333',
}

const FALLBACK_SNAPSHOT: ThemeSnapshot = { colors: FALLBACK_COLORS, dark: false }

const ThemeContext = createContext<ThemeSnapshot>(FALLBACK_SNAPSHOT)

export function ThemeColorsProvider({ children }: { children: ReactNode }) {
  const { theme } = useUniwind()
  const values = useCSSVariable(VARS)
  const dark = theme === 'dark'
  const key = values.map((v) => (typeof v === 'string' ? v : MISSING)).join('|')
  const snapshot = useMemo<ThemeSnapshot>(() => {
    const parts = key.split('|')
    const colors = Object.fromEntries(
      NAMES.map((n, i) => [n, parts[i] === undefined || parts[i] === MISSING ? FALLBACK_COLORS[n] : parts[i]]),
    ) as ThemeColors
    return { colors, dark }
  }, [key, dark])
  return createElement(ThemeContext.Provider, { value: snapshot }, children)
}

export function useTheme(): ThemeSnapshot {
  return useContext(ThemeContext)
}

export function useColors(): ThemeColors {
  return useContext(ThemeContext).colors
}

export function useNavigationTheme(): Theme {
  const { colors: c, dark } = useTheme()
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
