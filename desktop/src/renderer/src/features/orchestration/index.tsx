// Orchestration feature entry: registers Decisions page & commands, and exports
// overlays + reusable UI components.

import './DecisionsPage'
import './WorkersPanel'
import { DelegateDialog } from './DelegateDialog'
import { HandoffDialog } from './HandoffDialog'
import { ReviewPromptDialog, SideChatDialog } from './ReviewWithMenu'
import { BoardItemPreviewDialog, WorkerDiffDialog } from './WorkerDiffDialog'
import { WorkersCompareDialog } from './WorkersCompareDialog'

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
export {
  SidebarTreeCollapsedCount,
  SidebarTreeLeading,
  SidebarWorkerTree,
  workerNeedsAttentionInTree,
} from './SidebarWorkers'
export { WorkerView } from './WorkerView'
export {
  applyWorkerChanges,
  cleanupSettledWorkers,
  cleanupWorker,
  clearBoard,
  closeWorkerView,
  deleteBoardItem,
  dispatchMentionedModels,
  globalAttentionSummary,
  openAskAnotherModelDialog,
  openAskFromBoardItem,
  openBoardItemPreview,
  openDelegateDialog,
  openForwardWorkerDialog,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  openWorkerDiffDialog,
  openWorkersCompare,
  openWorkerView,
  previewRoute,
  publishBoardItem,
  quoteBoardItemToParent,
  reconcileWorkers,
  resumeCollaboration,
  setTreeExpanded,
  spawnDelegatedWorker,
  spawnDelegatedWorkers,
  spawnReviewWorker,
  spawnSideChat,
  updateBoardItem,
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
      <WorkersCompareDialog />
      <WorkerDiffDialog />
      <BoardItemPreviewDialog />
    </>
  )
}
