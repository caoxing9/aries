// The app's pages (Search, History, Import, Automations, Artifacts, Plugins, Settings,
// Usage), the command palette and the shortcuts: each module registers what
// it has when imported. `Overlays` is what they show over everything.

import './Search'
import './History'
import './Import'
import './Schedules'
import './Artifacts'
import './Todos'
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

/** The palette and the project dialogs, mounted once over the app. */
export function Overlays() {
  return (
    <>
      <Palette />
      <ProjectDialogs />
      <PageDialogs />
      <OrchestrationOverlays />
    </>
  )
}
