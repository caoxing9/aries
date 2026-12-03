// The app's pages (Search, History, Import, Automations, Plugins, Settings,
// Usage), the command palette and the shortcuts: each module registers what
// it has when imported. `Overlays` is what they show over everything.

import { useEffect } from 'react'
import { useSettings } from '@/store/settings'
import './Search'
import './History'
import './Import'
import './Schedules'
import './Plugins'
import './look'
import './Settings'
import './Usage'
import { Palette } from './Palette'
import { ProjectDialogs } from './Projects'
import { PageDialogs } from './dialogs'
import './shortcuts'
import './Inbox'
import { OrchestrationOverlays } from '../orchestration'

export { useShortcuts } from './shortcuts'
export { ProjectMenu } from './Projects'
export { ImportLink } from './Import'
export { openAddProject } from './store'
export { openChooseFolder, openImportProjects, openUpdate } from './dialogStore'

/** Light, dark or as macOS is: the window follows the setting. */
function useAppearance(): void {
  const appearance = useSettings((s) => s.appearance)
  useEffect(() => {
    void window.aries.setAppearance?.(appearance)
  }, [appearance])
}

/** The palette and the project dialogs, mounted once over the app. */
export function Overlays() {
  useAppearance()
  return (
    <>
      <Palette />
      <ProjectDialogs />
      <PageDialogs />
      <OrchestrationOverlays />
    </>
  )
}
