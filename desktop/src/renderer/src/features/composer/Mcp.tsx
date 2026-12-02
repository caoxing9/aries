// `/mcp`: Claude Code's MCP servers for the project, each with its state
// and tools; Sign in on one that asks for it. A server signed in to is
// there for conversations started after.

import { RotateCw, SquarePen } from 'lucide-react'
import { create } from 'zustand'
import { Modal, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { t, tf, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { draftAgent, notify, openAgentId, useApp } from '@/store/app'
import { type McpServer, serverLabel } from '../../../../shared/mcp'

interface McpState {
  cwd: string | null
  answer: { servers: McpServer[]; signIn: 'browser' | 'terminal' } | { error: string } | null
  signingIn: string[]
}

const useMcp = create<McpState>(() => ({ cwd: null, answer: null, signingIn: [] }))

function load(cwd: string): void {
  const api = window.aries.composer
  if (!api) return
  useMcp.setState({ answer: null })
  api
    .mcpStatus(cwd)
    .then((answer) => useMcp.getState().cwd === cwd && useMcp.setState({ answer }))
    .catch((e: Error) => useMcp.setState({ answer: { error: e.message } }))
}

export function openMcp(cwd: string): void {
  useMcp.setState({ cwd, answer: null })
  load(cwd)
}

function signIn(cwd: string, server: string): void {
  const api = window.aries.composer
  if (!api) return
  useMcp.setState((s) => ({ signingIn: [...s.signingIn, server] }))
  api
    .mcpSignIn(cwd, server)
    .then((r) => {
      if ('done' in r) notify(tf('Signed in to {}. A new conversation has it.', server))
      else if ('error' in r) notify(r.error, 'error')
      if (useMcp.getState().cwd === cwd && !('terminal' in r)) load(cwd)
    })
    .finally(() => useMcp.setState((s) => ({ signingIn: s.signingIn.filter((x) => x !== server) })))
}

const STATES: Record<string, [string, string]> = {
  connected: ['Connected', 'bg-success text-success'],
  'needs-auth': ['Needs sign-in', 'bg-warning text-warning'],
  failed: ['Failed', 'bg-destructive text-destructive'],
  pending: ['Connecting…', 'bg-muted-foreground text-muted-foreground'],
  disabled: ['Disabled', 'bg-muted-foreground/60 text-muted-foreground/70'],
}

export function McpDialog() {
  const { cwd, answer, signingIn } = useMcp()
  useZh()
  const close = () => useMcp.setState({ cwd: null, answer: null })
  return (
    <Modal
      open={!!cwd}
      onOpenChange={(open) => !open && close()}
      title={t('MCP servers')}
      about={<span className="font-mono text-[11.5px]">{cwd}</span>}
      width={560}
      footer={
        <>
          <Button variant="secondary" onClick={() => cwd && load(cwd)}>
            <RotateCw />
            {t('Refresh')}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              close()
              const agent = useApp.getState().agents[openAgentId() ?? '']
              if (agent?.workspaceId) draftAgent(agent.workspaceId)
            }}
          >
            <SquarePen />
            {t('New conversation')}
          </Button>
          <Button onClick={close}>{t('Done')}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-2" data-testid="mcp">
        {answer === null ? (
          <div className="flex flex-col items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Spinner className="size-5" />
            {t('Asking Claude Code…')}
          </div>
        ) : 'error' in answer ? (
          <div className="text-[13px] text-destructive">{answer.error}</div>
        ) : answer.servers.length === 0 ? (
          <div className="text-[13px] text-muted-foreground">
            {t('No MCP servers: add one with claude mcp add, or a plugin')}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border bg-card">
            {answer.servers.map((s, i) => {
              const [word, tone] = STATES[s.status] ?? STATES.pending
              const detail = s.error || (s.tools !== null ? tf('{} tools', s.tools) : s.target)
              const signing = signingIn.includes(s.name)
              return (
                <div key={s.name} className={cn('flex items-center gap-3 px-4 py-3', i > 0 && 'border-t')}>
                  <span className={cn('size-2 shrink-0 rounded-full', tone.split(' ')[0])} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium">{serverLabel(s.name)}</div>
                    <div className="truncate text-[12px] text-muted-foreground">
                      {s.scope ? `${s.scope} · ${detail}` : detail}
                    </div>
                  </div>
                  <span className={cn('text-[12px]', tone.split(' ')[1])}>{t(word)}</span>
                  {s.status === 'needs-auth' &&
                    (signing ? (
                      <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                        <Spinner className="size-3.5" />
                        {t('Waiting for the browser…')}
                      </span>
                    ) : (
                      <Button size="sm" onClick={() => cwd && signIn(cwd, s.name)}>
                        {t('Sign in')}
                      </Button>
                    ))}
                </div>
              )
            })}
          </div>
        )}
        <p className="text-[13px] leading-[19px] text-muted-foreground">
          {t('A server signed in to is there for conversations started after: start a new one to use it.')}
        </p>
      </div>
    </Modal>
  )
}
