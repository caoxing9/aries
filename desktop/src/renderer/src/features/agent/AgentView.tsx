import { useEffect, useState } from 'react'
import { type Agent, isRunning } from '@/lib/model'
import { formatTokens } from '@/lib/utils'
import { createAgent, type NewAgentChoice, rememberChoice, sendMessage, setDraft, stopAgent, useApp } from '@/store/app'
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
  const running = isRunning(agent)

  const submit = () => {
    const text = draft.trim()
    if (!text) return
    setDraft(agent.id, '')
    void sendMessage(agent.id, text)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Timeline agentId={agent.id} timeline={timeline} running={running} />
      <div className="relative mx-auto w-full max-w-[760px] px-6 pb-5">
        {/* The conversation fades out behind the message box. */}
        <div className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-background to-transparent" />
        {agent.pending.length > 0 && (
          <div className="mb-3 flex flex-col gap-3">
            {agent.pending.map((p) => (
              <PermissionCard key={p.id} agentId={agent.id} permission={p} />
            ))}
          </div>
        )}
        <Composer
          value={draft}
          onChange={(text) => setDraft(agent.id, text)}
          onSubmit={submit}
          onStop={() => stopAgent(agent.id)}
          running={running}
          autoFocus
          suggestion={agent.promptSuggestion}
          placeholder={running ? 'Working · a message joins this turn' : 'Reply…'}
          toolbar={
            <>
              <AgentPickers agent={agent} />
              <ContextMeter agent={agent} />
            </>
          }
        />
      </div>
    </div>
  )
}

/** A new agent in a workspace that has one already (a new tab). */
export function DraftAgentView({ workspaceId }: { workspaceId: string }) {
  const key = `new:${workspaceId}`
  const draft = useApp((s) => s.drafts[key] ?? '')
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])

  const submit = async () => {
    if (!choice.provider || !draft.trim()) return
    setBusy(true)
    rememberChoice(choice)
    const ok = await createAgent(workspaceId, { ...choice, prompt: draft })
    setBusy(false)
    if (ok) setDraft(key, '')
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pb-[12vh]">
      <div className="w-full max-w-[680px]">
        <h2 className="mb-6 text-center font-serif text-[26px] text-foreground/90">What should the agent do?</h2>
        <Composer
          value={draft}
          onChange={(text) => setDraft(key, text)}
          onSubmit={() => void submit()}
          busy={busy || !choice.provider}
          autoFocus
          placeholder="Describe the task…"
          toolbar={<DraftPickers value={choice} onChange={setChoice} />}
        />
      </div>
    </div>
  )
}
