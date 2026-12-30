import { Crosshair, PanelLeft } from 'lucide-react'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { toggleFocus, useFocus } from '@/store/focus'
import { toggleSidebar, useLayout } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { useShell } from '@/store/shell'
import { fontSizeOf } from './frame'

const AFTER_TRAFFIC_LIGHTS = 78
const AT_EDGE = 12
const TOGGLE = 28
const CONTROLS = TOGGLE * 2 + 2

export function useControlsLeft(): number {
  const fullScreen = useShell((s) => s.window.fullScreen)
  const zoom = fontSizeOf(useSettings((s) => s.fontSize)) / 14
  return window.aries?.platform === 'darwin' && !fullScreen ? Math.ceil(AFTER_TRAFFIC_LIGHTS / zoom) : AT_EDGE
}

export function useTitlebarInset(): number {
  const left = useControlsLeft()
  const hidden = useLayout((l) => l.sidebarHidden)
  return hidden ? left + CONTROLS + 8 : 0
}

export function TitlebarControls() {
  const beside = useControlsLeft()
  const hidden = useLayout((l) => l.sidebarHidden)
  const width = useLayout((l) => l.sidebarWidth)
  const focus = useFocus((s) => s.projectId)
  const project = useApp((s) => (focus ? s.projects[focus]?.name : undefined))
  const focused = project !== undefined
  const left = hidden ? beside : Math.max(beside, width - CONTROLS - 10)
  const focusLabel = focused ? `${t('Exit focus')} · ${project}` : t('Focus')
  return (
    <div
      className="no-drag fixed top-0 z-40 flex h-10 items-center gap-0.5"
      style={{ left }}
      data-testid="titlebar-controls"
    >
      <button
        type="button"
        aria-label={focusLabel}
        aria-pressed={focused}
        title={`${focusLabel}  ⌥⌘F`}
        onClick={toggleFocus}
        data-testid="focus-toggle"
        className={cn(
          'flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
          focused && 'bg-primary/[0.12] text-primary hover:bg-primary/[0.18] hover:text-primary',
        )}
      >
        <Crosshair className="size-(--icon-md)" />
      </button>
      <button
        type="button"
        aria-label={t('Toggle sidebar')}
        title={t('Toggle sidebar  ⌘B')}
        onClick={toggleSidebar}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
      >
        <PanelLeft className="size-(--icon-md)" />
      </button>
    </div>
  )
}
