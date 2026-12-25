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
