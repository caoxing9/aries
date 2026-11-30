// The explorer's Browser page, as the NSH app's (`store::Browser`): the
// page asked for (a change loads it) and what the page says of itself as
// it goes; what an address typed means.

import { create } from 'zustand'
import { openPanel, togglePanel, useLayout } from '@/store/layout'

export const BROWSER_PANEL = 'browser'

export interface BrowserState {
  /** The URL to load: a link pressed, the address typed. A change loads it. */
  source: string
  /** Counts each ask to load `source`, so the same address asked again loads again. */
  asked: number
  /** The page's own URL, once it navigated. */
  url: string
  title: string
  loading: boolean
  canBack: boolean
  canForward: boolean
}

export const useBrowser = create<BrowserState>(() => ({
  source: '',
  asked: 0,
  url: '',
  title: '',
  loading: false,
  canBack: false,
  canForward: false,
}))

/** What an address typed means: a URL as it is, a host made one, words a search. */
export function addressUrl(typed: string): string | null {
  const text = typed.trim()
  if (!text) return null
  if (text.includes('://') || text.startsWith('about:')) return text
  const host = text.split(/[/?#]/)[0] ?? ''
  const local = host.startsWith('localhost') || host.startsWith('127.') || host.startsWith('0.0.0.0')
  if (!text.includes(' ') && (local || host.includes('.'))) return `${local ? 'http' : 'https'}://${text}`
  const q = [...new TextEncoder().encode(text)]
    .map((b) => {
      const c = String.fromCharCode(b)
      if (/[A-Za-z0-9\-_.~]/.test(c)) return c
      if (c === ' ') return '+'
      return `%${b.toString(16).toUpperCase().padStart(2, '0')}`
    })
    .join('')
  return `https://www.google.com/search?q=${q}`
}

/** Opens `url` in the Browser page at the right (the panel opened). */
export function openInBrowser(url: string): void {
  useBrowser.setState((s) => ({ source: url, url, title: '', asked: s.asked + 1 }))
  openPanel(BROWSER_PANEL, 'right')
}

/** ⇧⌘B: shows the Browser page or, shown already, puts it away. */
export function toggleBrowser(): void {
  togglePanel(BROWSER_PANEL, 'right')
}

export const browserShown = (): boolean => useLayout.getState().right === BROWSER_PANEL
