import { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t, tf, useZh } from '@/i18n'
import {
  conversationMentions,
  type DirectModelTarget,
  mentionChoice,
  mentionIssue,
  mentionToken,
  parseLeadingModelMentions,
} from '@aries/core/mentions'
import {
  type Agent,
  bubbledPendingOf,
  isRunning,
  isWaitingOnWorkers,
  providerFamily,
  supervisedWorkersOf,
  workerOutcome,
} from '@aries/core/model'
import { resolvePanelSelectedChild } from '@aries/core/subagents'
import {
  createAgent,
  type NewAgentChoice,
  notify,
  onConnected,
  rememberChoice,
  setAgentAdditionalDirectories,
  setDraft,
  stopAgent,
  useApp,
} from '@/store/app'
import { useSettings } from '@/store/settings'
import { showExplorerTab, useLayout } from '@/store/layout'
import { useFitsExplorer } from '../WorkspaceView'
import { FindBar } from '../conversation/Find'
import { FIND_EVENT, type Subagent } from '@aries/core/conversation'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { TurnRail } from '../conversation/Outline'
import { ComposerNotes } from '../timeline/Notes'
import { ComposerQuotes } from '../timeline/Quotes'
import { consumeQuotes, notesOf, OPEN_TURNS, quotesOf, takeNotes, useTimelineUi } from '../timeline/store'
import { withNotes, withQuotes } from '@aries/core/text'
import {
  attachmentsOf,
  clearAttachments,
  commandsKey,
  firstMessage,
  holdQueue,
  imagesJson,
  loadAgentWork,
  markSentPersisted,
  payloadOf,
  sendFromComposer,
  setSendNextAs,
  useConversation,
} from '../conversation/store'
import { SubagentView } from '../conversation/SubagentView'
import {
  closeCommandDock,
  CommandDock,
  LiveSubagentBatchCard,
  useCommandDock,
  useCommandDockModel,
} from '../conversation/dock'
import { BackgroundWorkLine, ElsewhereBar, JumpToEnd } from '../conversation/Tracks'
import {
  closeWorkerView,
  dispatchMentionedModels,
  useOrchestration,
  WORKERS_PANEL_ID,
  WorkerView,
} from '../orchestration'
import { conversationContext, escapeComposer, invertedBehavior, runNative, steerFirstQueued } from '../composer/actions'
import { ChipPreview, ContextMeter, LimitBanner, QueueTrack } from '../composer/bars'
import { resolveDefaultMode } from '../composer/controls'
import type { Outgoing } from '../composer/doc'
import { conversationLabel, viewOf } from '../composer/editor'
import { McpDialog } from '../composer/Mcp'
import { native } from '@aries/core/slash'
import { Timeline } from '../timeline/Timeline'
import { Composer, ComposerHint } from './Composer'
import { HabitSuggestionsBar } from './HabitSuggestionsBar'
import { PermissionCard } from './PermissionCard'
import { AgentOfLabel, useAgentsHost } from '../hosts/borrow'
import { useProviders } from '../composer/providers'
import { AgentPickers, DraftPickers, initialChoice } from './pickers'
import { AdditionalDirsChip, WhereChip } from './WhereChip'

const NO_SUBS: Subagent[] = []

export function AgentView({ agent }: { agent: Agent }) {
  const workers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const openSub = useConversation((s) => (s.openSub?.parentId === agent.id ? s.openSub : null))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === agent.id ? s.openWorker : null))
  const explorerOpen = useLayout((s) => s.explorerOpen)
  const explorerRight = useLayout((s) => s.right)
  const fitsExplorer = useFitsExplorer()
  const dockedWorkerId = useMemo(() => {
    if (!fitsExplorer || !explorerOpen || explorerRight !== WORKERS_PANEL_ID) return undefined
    const selected = resolvePanelSelectedChild(agent.id, agent, workers, subs, openWorker, openSub)
    return selected?.kind === 'worker' ? selected.id : undefined
  }, [fitsExplorer, explorerOpen, explorerRight, openWorker, openSub, workers, agent, subs])
  const bubbled = useMemo(() => {
    const scope: Record<string, Agent> = { [agent.id]: agent }
    for (const w of workers) scope[w.id] = w
    return bubbledPendingOf(scope, agent.id, dockedWorkerId)
  }, [workers, agent, dockedWorkerId])
  const dockModel = useCommandDockModel(agent, dockedWorkerId)
  const cardPending =
    bubbled[0] &&
    (!bubbled[0].fromWorker ||
      !dockModel.inlineWorkerApproval ||
      bubbled[0].agent.id !== dockModel.inlineWorkerApproval.worker.id ||
      bubbled[0].permission.id !== dockModel.inlineWorkerApproval.permission.id)
      ? bubbled[0]
      : undefined
  const queued = useConversation((s) => s.queues[agent.id]?.length ?? 0)
  const running = isRunning(agent)
  const waiting = isWaitingOnWorkers(agent)
  const active = running || waiting
  const scroller = useRef<HTMLDivElement>(null)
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
  const turnFolds = useTimelineUi((s) => s.turnFolds[agent.id] ?? OPEN_TURNS)
  useEffect(() => setFinding(false), [turnFolds])
  const [dispatching, setDispatching] = useState(false)
  useZh()

  useEffect(() => onConnected(() => loadAgentWork(agent.id)), [agent.id])
  useEffect(() => {
    closeCommandDock()
    const open = useConversation.getState().openSub
    const w = useOrchestration.getState().openWorker
    if ((open && open.parentId !== agent.id) || (w && w.parentId !== agent.id)) closeWorkerView()
  }, [agent.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFinding(true)
        return
      }
      if (e.key === 'Escape' && useCommandDock.getState().stepsOpen) {
        e.preventDefault()
        closeCommandDock()
      }
    }
    const onFind = () => setFinding(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(FIND_EVENT, onFind)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(FIND_EVENT, onFind)
    }
  }, [agent.id])

  const submit = async (out: Outgoing): Promise<boolean> => {
    const allProviders = useApp.getState().providers
    const pendingQuotes = quotesOf(agent.id).filter((q) => q.text.trim())
    const loadedCommands = useConversation.getState().commands[commandsKey(agent.id, agent.provider, cwd)]
    const rawCommand = out.attachments.length
      ? null
      : native(
          out.message,
          providerFamily(agent.provider, allProviders),
          Array.isArray(loadedCommands) ? loadedCommands : undefined,
        )
    const command = rawCommand?.kind === 'clear' && pendingQuotes.length ? null : rawCommand
    if (command) {
      setSendNextAs(null)
      void runNative(command, agent, cwd)
      return true
    }
    const attached = attachmentsOf(agent.id)
    const behavior = useConversation.getState().sendNextAs ?? useSettings.getState().sendBehavior
    const { direct, issue } = conversationMentions(
      out.message,
      out.text,
      allProviders,
      attached,
      active && behavior === 'queue',
    )
    if (issue) {
      setSendNextAs(null)
      notify(issue, 'error')
      return false
    }
    if (direct) {
      setSendNextAs(null)
      if (!direct.prompt.trim()) {
        notify(t('Add a prompt after @model'))
        return false
      }
      const submittedDoc = viewOf(agent.id)?.state.doc
      const submittedNotes = notesOf(agent.id)
      const submittedQuotes = pendingQuotes.map((q) => ({ id: q.id, text: q.text }))
      let prompt = direct.prompt
      for (const id of out.conversations) {
        const context = conversationContext(id)
        if (context) prompt = prompt ? `${prompt}\n\n${context}` : context
      }
      if (pendingQuotes.length) {
        prompt = withQuotes(pendingQuotes, prompt)
      }
      const { images, attachments } = payloadOf(attached)
      setDispatching(true)
      try {
        const { created, failedTargets } = await dispatchMentionedModels(
          agent,
          direct.targets,
          withNotes(submittedNotes, prompt),
          {
            task: direct.prompt,
            images: imagesJson(images),
            attachments,
          },
        )
        if (viewOf(agent.id)?.state.doc !== submittedDoc) return false
        if (failedTargets.length === 0 && created.length > 0) {
          if (submittedNotes === notesOf(agent.id)) takeNotes(agent.id)
          if (submittedQuotes.length) consumeQuotes(agent.id, submittedQuotes)
          if (attached.length && attached === attachmentsOf(agent.id)) clearAttachments(agent.id)
          return true
        }
        if (created.length > 0 && failedTargets.length > 0) {
          const retryTokens = failedTargets.map(mentionToken).join(' ')
          const suffix = parseLeadingModelMentions(out.text, allProviders)?.prompt ?? direct.prompt
          setDraft(agent.id, `${retryTokens} ${suffix}`.trim())
        }
        return false
      } finally {
        setDispatching(false)
      }
    }
    let message = out.message
    const conversations: { id: string; name: string }[] = []
    for (const id of out.conversations) {
      const context = conversationContext(id)
      if (context) {
        message = message ? `${message}\n\n${context}` : context
        conversations.push({ id, name: conversationLabel(id) })
      }
    }
    const went = sendFromComposer(agent, message, conversations.length ? conversations : undefined)
    if (!went) setSendNextAs(null)
    return went
  }
  const stop = () => {
    if (queued) holdQueue(agent.id, true)
    stopAgent(agent.id)
  }
  useEffect(() => {
    if (fitsExplorer && (openWorker || openSub) && !useLayout.getState().explorerTabs.includes(WORKERS_PANEL_ID)) {
      showExplorerTab(WORKERS_PANEL_ID)
    }
  }, [fitsExplorer, openWorker, openSub])
  const actions = useMemo(
    () => ({ agentId: agent.id, readOnly: false, focusComposer: () => viewOf(agent.id)?.focus() }),
    [agent.id],
  )

  if (openSub && !fitsExplorer) return <SubagentView parentId={openSub.parentId} id={openSub.id} />
  if (openWorker && !fitsExplorer) return <WorkerView parentId={openWorker.parentId} workerId={openWorker.workerId} />

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col" onMouseDown={closeCommandDock}>
          <Timeline
            agentId={agent.id}
            running={running}
            scrollRef={scroller}
            turnFolds={finding ? undefined : turnFolds}
            keepLastTurnOpen={waiting || bubbled.length > 0 || workerOutcome(agent) !== 'completed'}
            onFarFromEnd={setFar}
            dockedTodos
            dockedSubagents
            liveSubagents={dockModel.suppressLastTurnSettled}
            footer={
              <>
                <LiveSubagentBatchCard agent={agent} model={dockModel} />
                <BackgroundWorkLine agent={agent} />
              </>
            }
          />
          <FindBar
            open={finding}
            onClose={() => {
              setFinding(false)
              viewOf(agent.id)?.focus()
            }}
            scroller={scroller}
            agentId={agent.id}
          />
          <TurnRail agentId={agent.id} />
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
        {cardPending && (
          <PermissionCard
            key={`${cardPending.agent.id}:${cardPending.permission.id}`}
            agentId={cardPending.agent.id}
            permission={cardPending.permission}
            source={
              cardPending.fromWorker
                ? {
                    label: cardPending.agent.lineage?.label || cardPending.agent.title,
                    provider: cardPending.agent.provider,
                    model: cardPending.agent.model,
                  }
                : undefined
            }
          />
        )}
        <LimitBanner provider={agent.provider} model={agent.model} />
        <HabitSuggestionsBar key={agent.id} agent={agent} hidden={active || dispatching || bubbled.length > 0} />
        <Composer
          ctx={{ key: agent.id, cwd, agentId: agent.id, provider: agent.provider }}
          placeholder={
            running ? placeholderWhileWorking() : waiting ? t('Waiting on sub-agents…') : t('Message the agent…')
          }
          onSubmit={submit}
          onSubmitAs={(out, behavior) => {
            setSendNextAs(behavior === 'inverted' ? invertedBehavior() : behavior)
            return submit(out)
          }}
          onStop={stop}
          onEscape={() => {
            if (useCommandDock.getState().stepsOpen) {
              closeCommandDock()
              return true
            }
            return escapeComposer(agent)
          }}
          onSendQueued={() => steerFirstQueued(agent.id)}
          running={active}
          busy={dispatching}
          autoFocus
          suggestion={agent.promptSuggestion}
          crown={
            <>
              <ElsewhereBar agent={agent} />
              <CommandDock agent={agent} model={dockModel} />
              <QueueTrack agent={agent} />
            </>
          }
          inside={
            <>
              <ComposerQuotes agentId={agent.id} />
              <ComposerNotes agentId={agent.id} />
            </>
          }
          left={
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
              <WhereChip workspaceId={agent.workspaceId} cwd={cwd} />
              <AgentOfLabel agentId={agent.id} />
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

export function DraftAgentView({ workspaceId }: { workspaceId: string }) {
  const key = `new:${workspaceId}`
  const cwd = useApp((s) => s.workspaces[workspaceId]?.directory)
  const providers = useProviders()
  const lent = useAgentsHost(workspaceId)
  const trusted = lent?.trusted === true
  const lastChoice = useApp((s) => s.lastChoice)
  const context = useConversation((s) => (s.attachments[key] ?? []).find((a) => a.kind === 'file' && a.context))
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice, trusted))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useZh()

  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice, trusted))
  }, [providers, lastChoice, trusted, choice.provider])

  const submit = async (out: Outgoing): Promise<boolean> => {
    if (!choice.provider || busy) return false
    const allProviders = useApp.getState().providers
    const loadedCommands = useConversation.getState().commands[commandsKey(undefined, choice.provider, cwd)]
    const command = out.attachments.length
      ? null
      : native(
          out.message,
          providerFamily(choice.provider, allProviders),
          Array.isArray(loadedCommands) ? loadedCommands : undefined,
        )
    if (command) {
      void runNative(command, undefined, cwd, choice)
      return true
    }
    const direct = parseLeadingModelMentions(out.message, allProviders)
    const attached = attachmentsOf(key)
    const issue = mentionIssue(direct, out.text, allProviders, attached, {
      singleTargetOnly: !!(attached.length || out.conversations.length),
    })
    if (issue) {
      notify(issue, 'error')
      return false
    }
    let activeChoice = choice
    let text = out.message
    let extraTargets: DirectModelTarget[] = []
    if (direct) {
      const target = direct.targets[0]
      const targetProvider =
        providers.find((entry) => entry.id === target.provider) ??
        allProviders.find((entry) => entry.id === target.provider)
      activeChoice = mentionChoice(
        choice,
        target,
        allProviders,
        resolveDefaultMode(targetProvider, useSettings.getState().defaultPermission),
      )
      if (!direct.prompt.trim() && out.conversations.length === 0 && out.attachments.length === 0) {
        setChoice(activeChoice)
        return true
      }
      text = direct.prompt
      extraTargets = direct.targets.slice(1)
    }
    for (const id of out.conversations) {
      const c = conversationContext(id)
      if (c) text = text ? `${text}\n\n${c}` : c
    }
    const first = await firstMessage(key, text)
    if (!first) return false
    setBusy(true)
    setError(null)
    if (!lent && !direct?.targets[0]?.role) rememberChoice(activeChoice)
    const ok = await createAgent(workspaceId, { ...activeChoice, ...first, agentRoleId: direct?.targets[0]?.role?.id })
    setBusy(false)
    if (ok) {
      markSentPersisted(first.messageId, first.prompt)
      setDraft(key, '')
      clearAttachments(key)
      if (extraTargets.length > 0) {
        const view = useApp.getState().view
        const created = view.kind === 'workspace' && view.agentId ? useApp.getState().agents[view.agentId] : undefined
        if (created) void dispatchMentionedModels(created, extraTargets, first.prompt)
      }
    } else setError(t('Could not start the agent'))
    return ok
  }

  const hint =
    error ?? (busy ? t('Starting…') : context && cwd ? tf('Continues from “{}” · runs in {}', context.name, cwd) : null)
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 px-6 pb-8">
      <div className="mx-auto w-full max-w-[calc(var(--content-width,868px)-48px)] px-2">
        <h2 className="text-2xl font-semibold">{t('New agent')}</h2>
      </div>
      <div className="mx-auto w-full max-w-[calc(var(--content-width,868px)-48px)]">
        <Composer
          ctx={{ key, cwd, provider: choice.provider }}
          placeholder={t('What should the agent do?')}
          onSubmit={submit}
          busy={busy || !choice.provider}
          autoFocus
          left={
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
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
