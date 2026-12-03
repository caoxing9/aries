// Orchestration feature entry: registers Decisions page & commands, and exports
// overlays + reusable UI components.

import './DecisionsPage'
import './WorkersPanel'
import { HandoffDialog } from './HandoffDialog'
import { ReviewPromptDialog, SideChatDialog } from './ReviewWithMenu'

export { ProviderStack } from './ProviderStack'
export { ReviewWithButton } from './ReviewWithMenu'
export { SessionInspectorCard, SessionInspectorTrigger } from './SessionInspector'
export {
  dismissSummaryOutside,
  resetSummaryPeek,
  SUMMARY_PIN_RESERVE,
  summaryDisplayMode,
  syncSummaryPaneWidth,
  toggleSummary,
  useSummaryLayout,
} from './summaryLayout'
export { SidebarTreeToggle, SidebarWorkerTree } from './SidebarWorkers'
export { WorkerView } from './WorkerView'
export {
  applyWorkerChanges,
  cleanupWorker,
  closeWorkerView,
  globalAttentionSummary,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  openWorkerView,
  resumeCollaboration,
  spawnReviewWorker,
  spawnSideChat,
  useOrchestration,
  WORKERS_PANEL_ID,
} from './store'

export function OrchestrationOverlays() {
  return (
    <>
      <HandoffDialog />
      <ReviewPromptDialog />
      <SideChatDialog />
    </>
  )
}
