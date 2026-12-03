// Right-hand Explorer panel displaying supervised child conversations (delegated
// workers, cross-model reviews, `/btw` side chats) side-by-side beside the main
// conversation, with a compact sibling-worker switcher strip at the top.

import { Users } from 'lucide-react'
import { useMemo } from 'react'
import { t, useZh } from '@/i18n'
import { isRunning, supervisedWorkersOf, type Workspace } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { registerPanel } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { openAgentId, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { StatusDot } from '../StatusDot'
import { openWorkerView, useOrchestration, WORKERS_PANEL_ID } from './store'
import { WorkerView } from './WorkerView'

function WorkersTabLabel() {
  useZh()
  const openWorker = useOrchestration((s) => s.openWorker)
  const worker = useApp((s) => (openWorker ? s.agents[openWorker.workerId] : undefined))
  if (!worker) return <>{t('Subtask')}</>
  return <span className="max-w-32 truncate">{worker.lineage?.label || conversationTitle(worker)}</span>
}

function WorkersPanel({ workspace }: { workspace: Workspace }) {
  useZh()
  const agents = useApp((s) => s.agents)
  const openWorker = useOrchestration((s) => s.openWorker)
  const activeAgentId = openAgentId()
  const parentId =
    openWorker?.parentId ??
    (activeAgentId && agents[activeAgentId]?.workspaceId === workspace.id ? activeAgentId : undefined)

  const siblings = useMemo(() => (parentId ? supervisedWorkersOf(agents, parentId) : []), [agents, parentId])
  const workerId =
    openWorker && agents[openWorker.workerId] && !agents[openWorker.workerId].archived
      ? openWorker.workerId
      : siblings[0]?.id

  if (!parentId || !workerId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-muted-foreground">
        <Users className="size-6 opacity-45" />
        <p className="text-[13px]">{t('Worker no longer exists')}</p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="workers-panel">
      {/* Compact sibling switcher when the parent conversation has multiple subtasks */}
      {siblings.length > 1 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2.5 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {siblings.map((w) => {
            const active = w.id === workerId
            const running = isRunning(w)
            const dot = w.pending.length ? 'needs-you' : running ? 'running' : w.status === 'error' ? 'failed' : 'done'
            return (
              <button
                key={w.id}
                type="button"
                onClick={() => openWorkerView(parentId, w.id)}
                className={cn(
                  'flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] transition-colors',
                  active
                    ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
                    : 'border-transparent bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <StatusDot status={dot} />
                <Mark provider={w.provider} size={12} />
                <span className="max-w-28 truncate">{w.lineage?.label || conversationTitle(w)}</span>
              </button>
            )
          })}
        </div>
      )}
      <WorkerView key={workerId} parentId={parentId} workerId={workerId} embedded />
    </div>
  )
}

registerPanel({
  id: WORKERS_PANEL_ID,
  label: 'Subtask',
  icon: <Users />,
  placement: 'right',
  order: 5,
  ephemeral: true,
  tabLabel: WorkersTabLabel,
  component: WorkersPanel,
})
