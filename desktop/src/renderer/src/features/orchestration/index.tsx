// Orchestration feature entry: registers Decisions page & commands, and exports
// overlays + reusable UI components.

import './DecisionsPage'
import './WorkersPanel'
import { DelegateDialog } from './DelegateDialog'
import { HandoffDialog } from './HandoffDialog'
import { ReviewPromptDialog, SideChatDialog } from './ReviewWithMenu'
import { BoardItemPreviewDialog, WorkerDiffDialog } from './WorkerDiffDialog'

export { MultiProviderReadyCard } from './OnboardingCards'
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
  openBoardItemPreview,
  openDelegateDialog,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  openWorkerDiffDialog,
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
      <WorkerDiffDialog />
      <BoardItemPreviewDialog />
    </>
  )
}
