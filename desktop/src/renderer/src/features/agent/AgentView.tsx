import { useEffect, useMemo, useRef, useState } from 'react'
import { t, tf, useZh } from '@/i18n'
import { type Agent, bubbledPendingOf, isRunning, providerFamily, supervisedWorkersOf } from '@aries/core/model'
import {
  createAgent,
  type NewAgentChoice,
  onConnected,
  rememberChoice,
  setAgentAdditionalDirectories,
  setDraft,
  stopAgent,
  useApp,
} from '@/store/app'
import { useSettings } from '@/store/settings'
import { EXPLORER_FITS, showExplorerTab, useLayout } from '@/store/layout'
import { useWindowWidth } from '../WorkspaceView'
import { FindBar } from '../conversation/Find'
import { FIND_EVENT } from '@aries/core/conversation'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { TurnRail } from '../conversation/Outline'
import { ComposerNotes } from '../timeline/Notes'
import {
  clearAttachments,
  closeSubagent,
  firstMessage,
  holdQueue,
  loadAgentWork,
  sendFromComposer,
  setSendNextAs,
  useConversation,
} from '../conversation/store'
import { SubagentView } from '../conversation/SubagentView'
import { BackgroundWorkLine, ElsewhereBar, JumpToEnd, WorkTracks } from '../conversation/Tracks'
import { closeWorkerView, useOrchestration, WORKERS_PANEL_ID, WorkerView } from '../orchestration'
import { conversationContext, escapeComposer, invertedBehavior, runNative } from '../composer/actions'
import { ChipPreview, ContextMeter, LimitBanner, QueueTrack } from '../composer/bars'
import type { Outgoing } from '../composer/doc'
import { viewOf } from '../composer/editor'
import { McpDialog } from '../composer/Mcp'
import { native } from '@aries/core/slash'
import { Timeline } from '../timeline/Timeline'
import { Composer, ComposerHint } from './Composer'
import { PermissionCard } from './PermissionCard'
import { AgentPickers, DraftPickers, initialChoice } from './pickers'
import { AdditionalDirsChip, WhereChip } from './WhereChip'

/** A conversation: its rows, what it waits on you for, and the message box. */
export function AgentView({ agent }: { agent: Agent }) {
  const agents = useApp((s) => s.agents)
  const timeline = useApp((s) => s.timelines[agent.id])
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const openSub = useConversation((s) => (s.openSub?.parentId === agent.id ? s.openSub : null))
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === agent.id ? s.openWorker : null))
  const explorerRight = useLayout((s) => s.right)
  const fitsExplorer = useWindowWidth() >= EXPLORER_FITS
  const dockedWorkerId = useMemo(() => {
    if (!fitsExplorer || explorerRight !== WORKERS_PANEL_ID) return undefined
    if (openWorker && agents[openWorker.workerId] && !agents[openWorker.workerId].archived) return openWorker.workerId
    return supervisedWorkersOf(agents, agent.id)[0]?.id
  }, [fitsExplorer, explorerRight, openWorker, agents, agent.id])
  const bubbled = useMemo(() => bubbledPendingOf(agents, agent.id, dockedWorkerId), [agents, agent.id, dockedWorkerId])
  const queued = useConversation((s) => s.queues[agent.id]?.length ?? 0)
  const running = isRunning(agent)
  const scroller = useRef<HTMLDivElement>(null)
  // The timeline's scrollbar, when the Mac shows one: the composer's column
  // leaves the same room on its right, so their edges line up.
  const [scrollbar, setScrollbar] = useState(0)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => setScrollbar(el.offsetWidth - el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [agent.id])
  const [far, setFar] = useState(false)
  const [finding, setFinding] = useState(false)
  useZh()

  // Its sub-agents and background work, now and on every reconnect.
  useEffect(() => onConnected(() => loadAgentWork(agent.id)), [agent.id])
  useEffect(() => {
    const open = useConversation.getState().openSub
    if (open && open.parentId !== agent.id) closeSubagent()
    const w = useOrchestration.getState().openWorker
    if (w && w.parentId !== agent.id) closeWorkerView()
  }, [agent.id])

  // ⌘F finds in the conversation.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFinding(true)
      }
    }
    const onFind = () => setFinding(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(FIND_EVENT, onFind)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(FIND_EVENT, onFind)
    }
  }, [])

  // One of Claude Code's interactive commands is Aries's to do; the
  // conversations mentioned go with their words after the message.
  const submit = (out: Outgoing): boolean => {
    const command = out.attachments.length
      ? null
      : native(out.message, providerFamily(agent.provider, useApp.getState().providers))
    if (command) {
      setSendNextAs(null)
      void runNative(command, agent, cwd)
      return true
    }
    let message = out.message
    for (const id of out.conversations) {
      const context = conversationContext(id)
      if (context) message += `\n\n${context}`
    }
    const went = sendFromComposer(agent, message)
    if (!went) setSendNextAs(null)
    return went
  }
  // Stopped with messages queued: they wait instead of going at once.
  const stop = () => {
    if (queued) holdQueue(agent.id, true)
    stopAgent(agent.id)
  }
  // If a worker was opened in narrow-window inline mode and the user widens the window, dock it into Explorer.
  useEffect(() => {
    if (fitsExplorer && openWorker && !useLayout.getState().explorerTabs.includes(WORKERS_PANEL_ID)) {
      showExplorerTab(WORKERS_PANEL_ID)
    }
  }, [fitsExplorer, openWorker])
  const actions = useMemo(
    () => ({ agentId: agent.id, readOnly: false, focusComposer: () => viewOf(agent.id)?.focus() }),
    [agent.id],
  )

  if (openSub) return <SubagentView parentId={openSub.parentId} id={openSub.id} />
  // On normal screens child conversations dock side-by-side in the right Explorer; narrow windows fall back inline.
  if (openWorker && !fitsExplorer) return <WorkerView parentId={openWorker.parentId} workerId={openWorker.workerId} />

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline
            agentId={agent.id}
            timeline={timeline}
            running={running}
            scrollRef={scroller}
            onFarFromEnd={setFar}
            dockedTodos
            footer={<BackgroundWorkLine agent={agent} />}
          />
          <FindBar
            open={finding}
            onClose={() => {
              setFinding(false)
              viewOf(agent.id)?.focus()
            }}
            scroller={scroller}
            version={timeline?.items}
          />
          <TurnRail agentId={agent.id} items={timeline?.items ?? []} />
        </div>
      </TimelineActionsContext.Provider>
      <div
        className="rail-gutter-6 relative mx-auto w-full pb-4"
        style={
          {
            '--sb': `${scrollbar}px`,
            maxWidth: `calc(var(--content-width, 868px) + ${scrollbar}px)`,
          } as React.CSSProperties
        }
      >
        <JumpToEnd
          shown={far}
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        />
        <WorkTracks agent={agent} />
        {bubbled[0] && (
          <PermissionCard
            key={`${bubbled[0].agent.id}:${bubbled[0].permission.id}`}
            agentId={bubbled[0].agent.id}
            permission={bubbled[0].permission}
            source={
              bubbled[0].fromWorker
                ? {
                    label: bubbled[0].agent.lineage?.label || bubbled[0].agent.title,
                    provider: bubbled[0].agent.provider,
                    model: bubbled[0].agent.model,
                  }
                : undefined
            }
          />
        )}
        <QueueTrack agent={agent} />
        <ElsewhereBar agent={agent} />
        <LimitBanner provider={agent.provider} />
        <Composer
          ctx={{ key: agent.id, cwd, agentId: agent.id, provider: agent.provider }}
          placeholder={running ? placeholderWhileWorking() : t('Message the agent…')}
          onSubmit={submit}
          onSubmitAs={(out, behavior) => {
            setSendNextAs(behavior === 'inverted' ? invertedBehavior() : behavior)
            return submit(out)
          }}
          onStop={stop}
          onEscape={() => escapeComposer(agent)}
          running={running}
          autoFocus
          suggestion={agent.promptSuggestion}
          inside={<ComposerNotes agentId={agent.id} />}
          left={
            <div className="flex min-w-0 flex-1 items-center gap-0.5">
              <WhereChip workspaceId={agent.workspaceId} cwd={cwd} />
              <AdditionalDirsChip
                provider={agent.provider}
                cwd={cwd}
                dirs={agent.additionalDirectories ?? []}
                onChange={(dirs) => setAgentAdditionalDirectories(agent.id, dirs)}
              />
            </div>
          }
          controls={
            <>
              <AgentPickers agent={agent} />
              <ContextMeter agent={agent} />
            </>
          }
        />
        <ChipPreview />
        <McpDialog />
      </div>
    </div>
  )
}

function placeholderWhileWorking(): string {
  switch (useSettings.getState().sendBehavior) {
    case 'queue':
      return t('Working · a message waits for this turn')
    case 'interrupt':
      return t('Working · a message stops this turn')
    default:
      return t('Working · a message joins this turn')
  }
}

/** A new agent in a workspace that has one already (a new tab): a draft. */
export function DraftAgentView({ workspaceId }: { workspaceId: string }) {
  const key = `new:${workspaceId}`
  const cwd = useApp((s) => s.workspaces[workspaceId]?.directory)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const context = useConversation((s) => (s.attachments[key] ?? []).find((a) => a.kind === 'file' && a.context))
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useZh()

  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const submit = async (out: Outgoing): Promise<boolean> => {
    if (!choice.provider || busy) return false
    const command = out.attachments.length
      ? null
      : native(out.message, providerFamily(choice.provider, useApp.getState().providers))
    if (command) {
      void runNative(command, undefined, cwd, choice)
      return true
    }
    let text = out.message
    for (const id of out.conversations) {
      const c = conversationContext(id)
      if (c) text += `\n\n${c}`
    }
    const first = await firstMessage(key, text)
    if (!first) return false
    setBusy(true)
    setError(null)
    rememberChoice(choice)
    const ok = await createAgent(workspaceId, { ...choice, ...first })
    setBusy(false)
    if (ok) {
      setDraft(key, '')
      clearAttachments(key)
    } else setError(t('Could not start the agent'))
    return ok
  }

  const hint =
    error ?? (busy ? t('Starting…') : context && cwd ? tf('Continues from “{}” · runs in {}', context.name, cwd) : null)
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 px-6 pb-8">
      <div className="mx-auto w-full max-w-[calc(var(--content-width,868px)-48px)] px-2">
        <h2 className="text-[22px] font-semibold">{t('New agent')}</h2>
      </div>
      <div className="mx-auto w-full max-w-[calc(var(--content-width,868px)-48px)]">
        <Composer
          ctx={{ key, cwd, provider: choice.provider }}
          placeholder={t('What should the agent do?')}
          onSubmit={submit}
          busy={busy || !choice.provider}
          autoFocus
          left={
            <div className="flex min-w-0 flex-1 items-center gap-0.5">
              <WhereChip workspaceId={workspaceId} cwd={cwd} />
              <AdditionalDirsChip
                provider={choice.provider}
                cwd={cwd}
                dirs={choice.additionalDirectories ?? []}
                onChange={(additionalDirectories) => setChoice({ ...choice, additionalDirectories })}
              />
            </div>
          }
          controls={<DraftPickers value={choice} onChange={setChoice} cwd={cwd} />}
        />
        <ComposerHint message={hint} error={!!error} />
        <ChipPreview />
        <McpDialog />
      </div>
    </div>
  )
}
