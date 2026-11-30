import { ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { goBack, goForward, useShell } from '@/store/shell'
import { toggleSidebar, useLayout } from '@/store/layout'

/** The traffic lights' room on macOS (`TRAFFIC_LIGHTS` in `src/main/window.ts`), and the controls' own. */
const AFTER_TRAFFIC_LIGHTS = 80
const AT_EDGE = 12
const CONTROLS_WIDTH = 3 * 28 + 2 * 2

/** Where the controls start: after the traffic lights, or at the edge in full screen. */
export function useControlsLeft(): number {
  const fullScreen = useShell((s) => s.window.fullScreen)
  return window.sophon?.platform === 'darwin' && !fullScreen ? AFTER_TRAFFIC_LIGHTS : AT_EDGE
}

/**
 * What a header at the window's top-left must leave free (`--titlebar-inset`):
 * nothing while the sidebar is there (its header takes the controls), else
 * room for the traffic lights and the controls.
 */
export function useTitlebarInset(): number {
  const left = useControlsLeft()
  const hidden = useLayout((l) => l.sidebarHidden)
  return hidden ? left + CONTROLS_WIDTH + 6 : 0
}

/** The narrowest the sidebar may be with the controls and its own buttons in its header. */
export const SIDEBAR_MIN_WIDTH = AFTER_TRAFFIC_LIGHTS + CONTROLS_WIDTH + 56

/**
 * Beside the traffic lights, where they stay whether the sidebar is shown
 * or not: hide or show the sidebar, back, forward.
 */
export function TitlebarControls() {
  const left = useControlsLeft()
  const hidden = useLayout((l) => l.sidebarHidden)
  const canBack = useShell((s) => s.history.back.length > 0)
  const canForward = useShell((s) => s.history.forward.length > 0)
  return (
    <div
      className="no-drag fixed top-2.5 z-40 flex items-center gap-0.5 [&_button]:size-7 [&_button]:text-muted-foreground [&_button:hover]:text-foreground"
      style={{ left }}
      data-testid="titlebar-controls"
    >
      <Button variant="ghost" size="icon" title={hidden ? 'Show sidebar (⌘B)' : 'Hide sidebar (⌘B)'} aria-label="Toggle sidebar" onClick={toggleSidebar}>
        <PanelLeft />
      </Button>
      <Button variant="ghost" size="icon" title="Back (⌘[)" aria-label="Back" disabled={!canBack} onClick={goBack}>
        <ArrowLeft />
      </Button>
      <Button variant="ghost" size="icon" title="Forward (⌘])" aria-label="Forward" disabled={!canForward} onClick={goForward}>
        <ArrowRight />
      </Button>
    </div>
  )
}
