import { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t, tf, useZh } from '@/i18n'
import {
  type DirectModelTarget,
  mentionChoice,
  mentionIssue,
  MODEL_MENTION_PREFIX,
  parseLeadingModelMentions,
} from '@aries/core/mentions'
import { type Agent, bubbledPendingOf, isRunning, providerFamily, supervisedWorkersOf } from '@aries/core/model'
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
import { consumeQuotes, notesOf, quotesOf, takeNotes } from '../timeline/store'
import { withNotes, withQuotes } from '@aries/core/text'
import {
  attachmentsOf,
  clearAttachments,
  firstMessage,
  holdQueue,
  imagesJson,
  loadAgentWork,
  payloadOf,
  sendFromComposer,
  setSendNextAs,
  useConversation,
} from '../conversation/store'
import { SubagentView } from '../conversation/SubagentView'
import { BackgroundWorkLine, ElsewhereBar, JumpToEnd, WorkTracks } from '../conversation/Tracks'
import {
  closeWorkerView,
  dispatchMentionedModels,
  useOrchestration,
  WORKERS_PANEL_ID,
  WorkerView,
} from '../orchestration'
import { conversationContext, escapeComposer, invertedBehavior, runNative, steerFirstQueued } from '../composer/actions'
import { ChipPreview, ContextMeter, LimitBanner, QueueTrack } from '../composer/bars'
import type { Outgoing } from '../composer/doc'
import { viewOf } from '../composer/editor'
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

/** A conversation: its rows, what it waits on you for, and the message box. */
export function AgentView({ agent }: { agent: Agent }) {
  const workers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const timeline = useApp((s) => s.timelines[agent.id])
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
    const w = useOrchestration.getState().openWorker
    if ((open && open.parentId !== agent.id) || (w && w.parentId !== agent.id)) closeWorkerView()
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
    const direct = parseLeadingModelMentions(out.message, allProviders)
    const attached = attachmentsOf(agent.id)
    const behavior = useConversation.getState().sendNextAs ?? useSettings.getState().sendBehavior
    const issue = mentionIssue(direct, out.text, allProviders, attached, { queued: running && behavior === 'queue' })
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
          // Keep pending quotes intact alongside retry tokens so retrying failed targets sends the exact same context.
          const retryTokens = failedTargets
            .map((x) => `@${MODEL_MENTION_PREFIX}${x.provider}${x.model ? `:${x.model}` : ''}`)
            .join(' ')
          const suffix = parseLeadingModelMentions(out.text, allProviders)?.prompt ?? direct.prompt
          setDraft(agent.id, `${retryTokens} ${suffix}`.trim())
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
  // If a child agent (worker or native sub-agent) was opened in narrow-window inline mode and the user widens the window, dock it into Explorer.
  useEffect(() => {
    if (fitsExplorer && (openWorker || openSub) && !useLayout.getState().explorerTabs.includes(WORKERS_PANEL_ID)) {
      showExplorerTab(WORKERS_PANEL_ID)
    }
  }, [fitsExplorer, openWorker, openSub])
  const actions = useMemo(
    () => ({ agentId: agent.id, readOnly: false, focusComposer: () => viewOf(agent.id)?.focus() }),
    [agent.id],
  )

  // On normal screens all child agents (workers & native sub-agents) dock side-by-side in the right Explorer; narrow windows fall back inline.
  if (openSub && !fitsExplorer) return <SubagentView parentId={openSub.parentId} id={openSub.id} />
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
        <HabitSuggestionsBar key={agent.id} agent={agent} hidden={running || dispatching || bubbled.length > 0} />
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
          onSendQueued={() => steerFirstQueued(agent.id)}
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

/** A new agent in a workspace that has one already (a new tab): a draft. */
export function DraftAgentView({ workspaceId }: { workspaceId: string }) {
  const key = `new:${workspaceId}`
  const cwd = useApp((s) => s.workspaces[workspaceId]?.directory)
  // Another computer's agents, in a workspace of theirs.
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
    const command = out.attachments.length ? null : native(out.message, providerFamily(choice.provider, allProviders))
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
      activeChoice = mentionChoice(choice, direct.targets[0], allProviders)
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
    // What another's agent starts with, its Bypass above all, is not for this computer's.
    if (!lent) rememberChoice(activeChoice)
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
