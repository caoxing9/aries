// The terminal's colours: the app's own background, text and clay cursor,
// and sixteen ANSI colours softened to sit on ivory (or on the dark warm
// grey), following the system's appearance as the rest of the app does.

import type { ITheme } from '@xterm/xterm'

const light = {
  black: '#3d3d3a',
  red: '#b53333',
  green: '#3f7a4f',
  yellow: '#9a6a12',
  blue: '#3a64a8',
  magenta: '#8a4f9e',
  cyan: '#2f7f86',
  white: '#a8a59b',
  brightBlack: '#6b6960',
  brightRed: '#c96442',
  brightGreen: '#4f9a63',
  brightYellow: '#b7791f',
  brightBlue: '#4f7cc4',
  brightMagenta: '#a463b8',
  brightCyan: '#3d9aa2',
  brightWhite: '#d6d3c8',
}

const dark = {
  black: '#3a3a37',
  red: '#e5675a',
  green: '#7cbf8e',
  yellow: '#e0a84a',
  blue: '#7aa5e0',
  magenta: '#c591d6',
  cyan: '#6cc0c6',
  white: '#d6d3c8',
  brightBlack: '#7d7a72',
  brightRed: '#f08a7e',
  brightGreen: '#97d4a7',
  brightYellow: '#f0c070',
  brightBlue: '#9dbdf0',
  brightMagenta: '#d9aee6',
  brightCyan: '#8fd6db',
  brightWhite: '#f5f4ee',
}

/** The system's dark mode. Where there is no window (the tests run in Node), a stand-in that is never dark. */
export const darkQuery: MediaQueryList =
  typeof window === 'undefined'
    ? ({ matches: false, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList)
    : window.matchMedia('(prefers-color-scheme: dark)')

export function terminalTheme(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  const isDark = darkQuery.matches
  const background = v('--background', isDark ? '#262624' : '#faf9f5')
  const primary = v('--primary', '#c96442')
  return {
    ...(isDark ? dark : light),
    background,
    foreground: v('--foreground', isDark ? '#f5f4ee' : '#1f1e1d'),
    cursor: primary,
    cursorAccent: background,
    selectionBackground: isDark ? 'rgba(217, 119, 87, 0.32)' : 'rgba(201, 100, 66, 0.22)',
    selectionInactiveBackground: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.07)',
    scrollbarSliderBackground: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.12)',
    scrollbarSliderHoverBackground: isDark ? 'rgba(255, 255, 255, 0.2)' : 'rgba(0, 0, 0, 0.2)',
    scrollbarSliderActiveBackground: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(0, 0, 0, 0.28)',
  }
}
