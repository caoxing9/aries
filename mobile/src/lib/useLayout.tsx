// The window's layout for the screens: the native report (modules/aries-layout)
// and the window's size, turned into `Layout` (lib/layout.ts); and the
// sidebar's state, which outlives a fold.

import * as SecureStore from 'expo-secure-store'
import { createContext, use, useEffect, useState, type ReactNode } from 'react'
import { Platform, StyleSheet, useWindowDimensions } from 'react-native'
import { create } from 'zustand'
import { nativeLayoutMetricsView } from '../../modules/aries-layout'
import { useHosts } from './hosts'
import { deriveLayout, deviceType, PHONE, type DeviceType, type Layout, type LayoutMetrics } from './layout'

const IS_PAD = Platform.OS === 'ios' && Platform.isPad
const Observer = Platform.OS === 'ios' ? nativeLayoutMetricsView() : null

export interface WindowLayout extends Layout {
  readonly device: DeviceType
  readonly metrics: LayoutMetrics | null
}

const Context = createContext<WindowLayout>({
  ...deriveLayout({ width: 0, height: 0, isPad: IS_PAD, metrics: null }),
  device: deviceType(IS_PAD, null),
  metrics: null,
})

export function LayoutProvider({ children }: { children: ReactNode }) {
  const { width, height } = useWindowDimensions()
  const [metrics, setMetrics] = useState<LayoutMetrics | null>(null)
  // Pairing (no computer yet) is one screen, whatever the window.
  const paired = useHosts((s) => s.current !== null)
  const preferredWidth = useSidebar((s) => s.width)
  useEffect(loadSidebar, [])
  const layout = paired ? deriveLayout({ width, height, isPad: IS_PAD, metrics, preferredWidth }) : PHONE
  const value: WindowLayout = { ...layout, device: deviceType(IS_PAD, metrics), metrics }
  return (
    <Context value={value}>
      {Observer && (
        <Observer
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          onMetricsChange={(e) => setMetrics(e.nativeEvent)}
        />
      )}
      {children}
    </Context>
  )
}

export function useLayout(): WindowLayout {
  return use(Context)
}

/**
 * The sidebar. `hidden`: put away beside the conversation (split), the conversation the window's
 * width until it is shown again. `open`: floating over it (overlay), until a conversation is picked.
 * `width`: as last dragged, null for the window's own. `hidden` and `width` are kept across launches
 * (as Lody keeps its sidebar's).
 */
export const useSidebar = create<{ hidden: boolean; open: boolean; width: number | null }>(() => ({
  hidden: false,
  open: false,
  width: null,
}))

const KEY = 'aries.sidebar'

function loadSidebar() {
  SecureStore.getItemAsync(KEY)
    .then((text) => {
      if (!text) return
      const saved = JSON.parse(text) as { hidden?: unknown; width?: unknown }
      useSidebar.setState({
        hidden: saved.hidden === true,
        width: typeof saved.width === 'number' ? saved.width : null,
      })
    })
    .catch(() => {})
}

function saveSidebar() {
  const { hidden, width } = useSidebar.getState()
  SecureStore.setItemAsync(KEY, JSON.stringify({ hidden, width })).catch(() => {})
}

/** Shows or puts away the sidebar, as the layout has it. */
export function toggleSidebar(mode: Layout['mode']) {
  if (mode === 'overlay') useSidebar.setState((s) => ({ open: !s.open }))
  else {
    useSidebar.setState((s) => ({ hidden: !s.hidden }))
    saveSidebar()
  }
}

/** The sidebar's width as dragged to; null: the window's own again. */
export function setSidebarWidth(width: number | null) {
  useSidebar.setState({ width: width === null ? null : Math.round(width) })
  saveSidebar()
}
