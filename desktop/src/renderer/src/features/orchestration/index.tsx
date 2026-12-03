// Orchestration feature entry: registers Decisions page & commands, and exports
// overlays + reusable UI components.

import './DecisionsPage'
import './WorkersPanel'
import { DelegateDialog } from './DelegateDialog'
import { HandoffDialog } from './HandoffDialog'
import { ReviewPromptDialog, SideChatDialog } from './ReviewWithMenu'

export { MultiProviderReadyCard } from './OnboardingCards'
export { ProviderStack } from './ProviderStack'
export { ReviewWithButton } from './ReviewWithMenu'
export { SessionInspector, SUMMARY_PANEL_ID } from './SessionInspector'
export { SidebarTreeToggle, SidebarWorkerTree } from './SidebarWorkers'
export { WorkerView } from './WorkerView'
export {
  applyWorkerChanges,
  cleanupWorker,
  closeWorkerView,
  globalAttentionSummary,
  openDelegateDialog,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  openWorkerView,
  resumeCollaboration,
  spawnDelegatedWorker,
  spawnReviewWorker,
  spawnSideChat,
  useOrchestration,
  WORKERS_PANEL_ID,
} from './store'

export function OrchestrationOverlays() {
  return (
    <>
      <HandoffDialog />
      <DelegateDialog />
      <ReviewPromptDialog />
      <SideChatDialog />
    </>
  )
}
