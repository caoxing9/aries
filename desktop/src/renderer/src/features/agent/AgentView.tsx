import { useEffect, useMemo, useRef, useState } from 'react'
import { type Agent, isRunning } from '@/lib/model'
import { formatTokens } from '@/lib/utils'
import { createAgent, type NewAgentChoice, onConnected, rememberChoice, setDraft, stopAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { DropOverlay, useFileDrop } from '../conversation/Attachments'
import { FindBar } from '../conversation/Find'
import { FIND_EVENT } from '../conversation/lib'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { TurnRail } from '../conversation/Outline'
import { ComposerNotes } from '../timeline/Notes'
import { t, tf } from '@/i18n'
import { Info } from 'lucide-react'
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
import { ElsewhereBar, JumpToEnd, QueueTrack, SendAs, WorkTracks } from '../conversation/Tracks'
import { Timeline } from '../timeline/Timeline'
import { Composer } from './Composer'
import { PermissionCard } from './PermissionCard'
import { AgentPickers, DraftPickers, initialChoice } from './pickers'

function ContextMeter({ agent }: { agent: Agent }) {
  if (!agent.contextUsed || !agent.contextMax) return null
  const share = Math.min(1, agent.contextUsed / agent.contextMax)
  return (
    <span
      className="ml-auto flex items-center gap-1.5 pr-1 text-[11.5px] text-muted-foreground tabular-nums"
      title={`${agent.contextUsed.toLocaleString()} of ${agent.contextMax.toLocaleString()} tokens${
        agent.costUsd ? ` · $${agent.costUsd.toFixed(2)}` : ''
      }`}
    >
      <svg viewBox="0 0 16 16" className="size-3.5 -rotate-90">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke={share > 0.85 ? 'var(--destructive)' : 'currentColor'}
          strokeWidth="2"
          strokeDasharray={`${share * 37.7} 37.7`}
          strokeLinecap="round"
        />
      </svg>
      {formatTokens(agent.contextUsed)}
    </span>
  )
}

/** A conversation: its rows, what it waits on you for, and the message box. */
export function AgentView({ agent }: { agent: Agent }) {
  const timeline = useApp((s) => s.timelines[agent.id])
  const draft = useApp((s) => s.drafts[agent.id] ?? '')
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const openSub = useConversation((s) => (s.openSub?.parentId === agent.id ? s.openSub : null))
  const queued = useConversation((s) => s.queues[agent.id]?.length ?? 0)
  const running = isRunning(agent)
  const scroller = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [far, setFar] = useState(false)
  const [finding, setFinding] = useState(false)
  const drop = useFileDrop(agent.id)

  // Its sub-agents and background work, now and on every reconnect.
  useEffect(() => onConnected(() => loadAgentWork(agent.id)), [agent.id])
  useEffect(() => {
    const open = useConversation.getState().openSub
    if (open && open.parentId !== agent.id) closeSubagent()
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

  const submit = () => {
    if (sendFromComposer(agent, useApp.getState().drafts[agent.id] ?? '')) setDraft(agent.id, '')
  }
  // Stopped with messages queued: they wait instead of going at once.
  const stop = () => {
    if (queued) holdQueue(agent.id, true)
    stopAgent(agent.id)
  }
  const actions = useMemo(
    () => ({ agentId: agent.id, readOnly: false, focusComposer: () => textarea.current?.focus() }),
    [agent.id],
  )

  if (openSub) return <SubagentView parentId={openSub.parentId} id={openSub.id} />

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" {...drop.handlers}>
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={agent.id} timeline={timeline} running={running} scrollRef={scroller} onFarFromEnd={setFar} />
          <FindBar
            open={finding}
            onClose={() => {
              setFinding(false)
              textarea.current?.focus()
            }}
            scroller={scroller}
            version={timeline?.items}
          />
          <TurnRail agentId={agent.id} items={timeline?.items ?? []} />
        </div>
      </TimelineActionsContext.Provider>
      <div className="relative mx-auto w-full max-w-[868px] px-6 pb-4">
        <JumpToEnd
          shown={far}
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        />
        <WorkTracks agent={agent} />
        {agent.pending[0] && <PermissionCard key={agent.pending[0].id} agentId={agent.id} permission={agent.pending[0]} />}
        <QueueTrack agent={agent} />
        <ElsewhereBar agent={agent} />
        <ComposerNotes agentId={agent.id} />
        <Composer
          value={draft}
          onChange={(text) => setDraft(agent.id, text)}
          onSubmit={submit}
          onSubmitOther={() => {
            setSendNextAs(useSettings.getState().sendBehavior === 'queue' ? 'steer' : 'queue')
            submit()
          }}
          onStop={stop}
          running={running}
          autoFocus
          suggestion={agent.promptSuggestion}
          placeholder={running ? placeholderWhileWorking() : t('Message the agent…')}
          context={{ key: agent.id, cwd, agentId: agent.id }}
          sendAs={<SendAs onSend={submit} />}
          textareaRef={textarea}
          dropZone={false}
          toolbar={
            <>
              <AgentPickers agent={agent} />
              <ContextMeter agent={agent} />
            </>
          }
        />
      </div>
      <DropOverlay shown={drop.over} />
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

/** A new agent in a workspace that has one already (a new tab). */
export function DraftAgentView({ workspaceId }: { workspaceId: string }) {
  const key = `new:${workspaceId}`
  const draft = useApp((s) => s.drafts[key] ?? '')
  const cwd = useApp((s) => s.workspaces[workspaceId]?.directory)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const forking = useConversation((s) => (s.attachments[key] ?? []).some((a) => a.kind === 'file' && a.context))
  const forkedFrom = useConversation((s) => (s.attachments[key] ?? []).find((a) => a.kind === 'file' && a.context)?.name)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const submit = async () => {
    if (!choice.provider) return
    const first = await firstMessage(key, draft)
    if (!first) return
    setBusy(true)
    rememberChoice(choice)
    const ok = await createAgent(workspaceId, { ...choice, ...first })
    setBusy(false)
    if (ok) {
      setDraft(key, '')
      clearAttachments(key)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 px-6 pb-8">
      <div className="mx-auto w-full max-w-[820px] px-2">
        <h2 className="text-[22px] font-semibold">{t('New agent')}</h2>
      </div>
      <div className="mx-auto w-full max-w-[820px]">
        <Composer
          value={draft}
          onChange={(text) => setDraft(key, text)}
          onSubmit={() => void submit()}
          busy={busy || !choice.provider}
          autoFocus
          placeholder={t('What should the agent do?')}
          context={{ key, cwd, provider: choice.provider }}
          toolbar={<DraftPickers value={choice} onChange={setChoice} />}
        />
      </div>
      {(busy || forking) && (
        <div className="mx-auto flex w-full max-w-[820px] items-center gap-1.5 px-2">
          <Info className="size-3.5 shrink-0 text-(--fg-faint)" />
          <span className="selectable text-[12px] text-muted-foreground">
            {busy ? t('Starting…') : tf('Continues from “{}” · runs in {}', forkedFrom ?? '', cwd ?? '')}
          </span>
        </div>
      )}
    </div>
  )
}
