import { useEffect, useMemo, useRef, useState } from 'react'
import { t, tf, useZh } from '@/i18n'
import { type DirectModelTarget, MODEL_MENTION_PREFIX, parseLeadingModelMentions } from '@aries/core/mentions'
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
import { ComposerQuotes } from '../timeline/Quotes'
import { consumeQuotes, quotesOf } from '../timeline/store'
import { withQuotes } from '@aries/core/text'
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
import {
  closeWorkerView,
  dispatchMentionedModels,
  openDelegateDialog,
  useOrchestration,
  WORKERS_PANEL_ID,
  WorkerView,
} from '../orchestration'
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
  const [dispatching, setDispatching] = useState(false)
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

  // One of Claude Code's interactive commands is Aries's to do; leading `@model`
  // mentions dispatch straight to the chosen model(s) with zero modal; mid-sentence
  // `@model` or plain spoken requests go straight to the main agent.
  const submit = async (out: Outgoing): Promise<boolean> => {
    const allProviders = useApp.getState().providers
    const pendingQuotes = quotesOf(agent.id).filter((q) => q.text.trim())
    const rawCommand = out.attachments.length ? null : native(out.message, providerFamily(agent.provider, allProviders))
    const command = rawCommand?.kind === 'clear' && pendingQuotes.length ? null : rawCommand
    if (command) {
      setSendNextAs(null)
      void runNative(command, agent, cwd)
      return true
    }
    const direct = out.attachments.length ? null : parseLeadingModelMentions(out.message, allProviders)
    if (direct) {
      setSendNextAs(null)
      const submittedQuotes = pendingQuotes.map((q) => ({ id: q.id, text: q.text }))
      let prompt = direct.prompt
      for (const id of out.conversations) {
        const context = conversationContext(id)
        if (context) prompt = prompt ? `${prompt}\n\n${context}` : context
      }
      if (pendingQuotes.length) {
        prompt = withQuotes(pendingQuotes, prompt)
      }
      if (!prompt.trim()) {
        openDelegateDialog(agent, {
          title: t('Ask another model'),
          defaultProviders: direct.targets.map((x) => x.provider),
          defaultTargets: direct.targets,
        })
        return true
      }
      setDispatching(true)
      try {
        const { created, failedTargets } = await dispatchMentionedModels(agent, direct.targets, prompt)
        if (failedTargets.length === 0 && created.length > 0) {
          if (submittedQuotes.length) consumeQuotes(agent.id, submittedQuotes)
          return true
        }
        if (created.length > 0 && failedTargets.length > 0) {
          // Keep pending quotes intact alongside retry tokens so retrying failed targets sends the exact same context.
          const retryTokens = failedTargets
            .map((x) => `@${MODEL_MENTION_PREFIX}${x.provider}${x.model ? `:${x.model}` : ''}`)
            .join(' ')
          setDraft(agent.id, `${retryTokens} ${direct.prompt}`.trim())
        }
        return false
      } finally {
        setDispatching(false)
      }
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
        <LimitBanner provider={agent.provider} model={agent.model} />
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
          busy={dispatching}
          autoFocus
          suggestion={agent.promptSuggestion}
          inside={
            <>
              <ComposerQuotes agentId={agent.id} />
              <ComposerNotes agentId={agent.id} />
            </>
          }
          left={
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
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
    const allProviders = useApp.getState().providers
    const command = out.attachments.length ? null : native(out.message, providerFamily(choice.provider, allProviders))
    if (command) {
      void runNative(command, undefined, cwd, choice)
      return true
    }
    const direct = parseLeadingModelMentions(out.message, allProviders)
    let activeChoice = choice
    let text = out.message
    let extraTargets: DirectModelTarget[] = []
    if (direct) {
      const firstTarget = direct.targets[0]
      const targetProvider = allProviders.find((p) => p.id === firstTarget.provider)
      const pickedModel =
        (firstTarget.model ? targetProvider?.models.find((m) => m.id === firstTarget.model) : undefined) ??
        targetProvider?.models.find((m) => m.isDefault) ??
        targetProvider?.models[0]
      activeChoice = {
        ...choice,
        provider: firstTarget.provider,
        model: firstTarget.model || pickedModel?.id,
        thinkingId: pickedModel?.defaultThinking,
        modeId:
          firstTarget.provider === choice.provider
            ? choice.modeId
            : (targetProvider?.defaultMode ?? targetProvider?.modes[0]?.id),
      }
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
    rememberChoice(activeChoice)
    const ok = await createAgent(workspaceId, { ...activeChoice, ...first })
    setBusy(false)
    if (ok) {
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
