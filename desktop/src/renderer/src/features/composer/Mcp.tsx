// `/mcp`: MCP servers for the project.
// - Claude Code: queried through the Agent SDK / `claude mcp list`, with browser sign-in.
// - Antigravity: managed via `aries-service` (`<profile>/config/mcp_config.json` + project `.mcp.json`),
//   supporting add, remove, and enable/disable without leaving Aries.

import { Plus, RotateCw, SquarePen, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { create } from 'zustand'
import { Modal, Spinner, Switch } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { t, tf, useZh } from '@/i18n'
import { providerFamily } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { client, draftAgent, notify, openAgentId, useApp } from '@/store/app'
import { type McpServer, serverLabel } from '../../../../shared/mcp'

interface ManagedMcpServer extends McpServer {
  transport?: string
  editable?: boolean
}

type Answer = { servers: ManagedMcpServer[]; signIn: 'browser' | 'terminal' | 'managed' } | { error: string }

interface McpState {
  cwd: string | null
  provider: string | null
  answer: Answer | null
  signingIn: string[]
  mutating: boolean
}

const useMcp = create<McpState>(() => ({ cwd: null, provider: null, answer: null, signingIn: [], mutating: false }))

function isAntigravityProvider(provider: string | null): boolean {
  if (!provider) return false
  return providerFamily(provider, useApp.getState().providers) === 'antigravity'
}

function parseManagedServers(payload: Record<string, unknown>): ManagedMcpServer[] {
  const list = Array.isArray(payload.servers) ? payload.servers : []
  return list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((s) => ({
      name: String(s.name ?? ''),
      status: String(s.status ?? 'enabled'),
      scope: String(s.scope ?? ''),
      target: String(s.target ?? ''),
      tools: typeof s.tools === 'number' ? s.tools : null,
      error: String(s.error ?? ''),
      transport: typeof s.transport === 'string' ? s.transport : undefined,
      editable: s.editable === true,
    }))
    .filter((s) => !!s.name)
}

function load(cwd: string, provider: string | null): void {
  useMcp.setState({ answer: null })
  if (isAntigravityProvider(provider) && provider) {
    client
      .request('provider.mcp.list.request', { provider, cwd }, 30_000)
      .then((payload) => {
        const cur = useMcp.getState()
        if (cur.cwd === cwd && cur.provider === provider) {
          useMcp.setState({ answer: { servers: parseManagedServers(payload), signIn: 'managed' } })
        }
      })
      .catch((e: Error) => useMcp.setState({ answer: { error: e.message } }))
    return
  }
  const api = window.aries.composer
  if (!api) return
  api
    .mcpStatus(cwd)
    .then((answer) => useMcp.getState().cwd === cwd && useMcp.setState({ answer }))
    .catch((e: Error) => useMcp.setState({ answer: { error: e.message } }))
}

export function openMcp(cwd: string, provider?: string): void {
  const resolved = provider ?? null
  useMcp.setState({ cwd, provider: resolved, answer: null, mutating: false })
  load(cwd, resolved)
}

function signIn(cwd: string, provider: string | null, server: string): void {
  const api = window.aries.composer
  if (!api) return
  useMcp.setState((s) => ({ signingIn: [...s.signingIn, server] }))
  api
    .mcpSignIn(cwd, server)
    .then((r) => {
      if ('done' in r) notify(tf('Signed in to {}. A new conversation has it.', server))
      else if ('error' in r) notify(r.error, 'error')
      if (useMcp.getState().cwd === cwd && !('terminal' in r)) load(cwd, provider)
    })
    .finally(() => useMcp.setState((s) => ({ signingIn: s.signingIn.filter((x) => x !== server) })))
}

async function mutate(cwd: string, provider: string, body: Record<string, unknown>): Promise<boolean> {
  useMcp.setState({ mutating: true })
  try {
    const payload = await client.request('provider.mcp.mutate.request', { provider, cwd, ...body }, 30_000)
    const cur = useMcp.getState()
    if (cur.cwd === cwd && cur.provider === provider) {
      useMcp.setState({ answer: { servers: parseManagedServers(payload), signIn: 'managed' } })
    }
    return true
  } catch (error) {
    notify((error as Error).message || t('Could not update MCP servers'), 'error')
    return false
  } finally {
    useMcp.setState({ mutating: false })
  }
}

const STATES: Record<string, [string, string]> = {
  connected: ['Connected', 'bg-success text-success'],
  enabled: ['Enabled', 'bg-success text-success'],
  'needs-auth': ['Needs sign-in', 'bg-warning text-warning'],
  failed: ['Failed', 'bg-destructive text-destructive'],
  pending: ['Connecting…', 'bg-muted-foreground text-muted-foreground'],
  disabled: ['Disabled', 'bg-muted-foreground/60 text-muted-foreground/70'],
}

export function McpDialog() {
  const { cwd, provider, answer, signingIn, mutating } = useMcp()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [target, setTarget] = useState('')
  const [argsText, setArgsText] = useState('')
  useZh()
  const managed = isAntigravityProvider(provider)
  const close = () => {
    setAdding(false)
    setName('')
    setTarget('')
    setArgsText('')
    useMcp.setState({ cwd: null, provider: null, answer: null, mutating: false })
  }
  const isUrl = /^https?:\/\//i.test(target.trim())
  const submitAdd = async () => {
    if (!cwd || !provider || !name.trim() || !target.trim()) return
    const args = !isUrl && argsText.trim() ? argsText.trim().split(/\s+/) : []
    const ok = await mutate(cwd, provider, {
      action: 'add',
      name: name.trim(),
      target: target.trim(),
      ...(args.length ? { args } : {}),
    })
    if (ok) {
      setAdding(false)
      setName('')
      setTarget('')
      setArgsText('')
    }
  }
  return (
    <Modal
      open={!!cwd}
      onOpenChange={(open) => !open && close()}
      title={t('MCP servers')}
      about={<span className="font-mono text-[11.5px]">{cwd}</span>}
      width={560}
      footer={
        <>
          <Button variant="secondary" onClick={() => cwd && load(cwd, provider)}>
            <RotateCw />
            {t('Refresh')}
          </Button>
          {managed && !adding && (
            <Button variant="secondary" onClick={() => setAdding(true)}>
              <Plus />
              {t('Add server')}
            </Button>
          )}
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
        {managed && adding && (
          <div className="flex flex-col gap-2 rounded-xl border bg-card p-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('Server name')}
                className="h-8 text-[13px]"
              />
              <Input
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder={t('Command or URL')}
                className="h-8 font-mono text-[12.5px]"
              />
            </div>
            {!isUrl && (
              <Input
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder={t('Args (space-separated, optional)')}
                className="h-8 font-mono text-[12.5px]"
              />
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                {t('Cancel')}
              </Button>
              <Button size="sm" disabled={mutating || !name.trim() || !target.trim()} onClick={() => void submitAdd()}>
                {t('Add')}
              </Button>
            </div>
          </div>
        )}
        {answer === null ? (
          <div className="flex flex-col items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Spinner className="size-5" />
            {managed ? t('Loading MCP servers…') : t('Asking Claude Code…')}
          </div>
        ) : 'error' in answer ? (
          <div className="text-[13px] text-destructive">{answer.error}</div>
        ) : answer.servers.length === 0 ? (
          <div className="text-[13px] text-muted-foreground">
            {managed
              ? t('No MCP servers configured yet')
              : t('No MCP servers: add one with claude mcp add, or a plugin')}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border bg-card">
            {answer.servers.map((s, i) => {
              const [word, tone] = STATES[s.status] ?? STATES.pending
              const detail = s.error || (s.tools !== null ? tf('{} tools', s.tools) : s.target)
              const meta = [s.scope, s.transport, detail].filter(Boolean).join(' · ')
              const signing = signingIn.includes(s.name)
              const enabled = s.status !== 'disabled'
              return (
                <div
                  key={`${s.scope}:${s.name}`}
                  className={cn('flex items-center gap-3 px-4 py-3', i > 0 && 'border-t')}
                >
                  <span className={cn('size-2 shrink-0 rounded-full', tone.split(' ')[0])} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium">{serverLabel(s.name)}</div>
                    <div className="truncate text-[12px] text-muted-foreground">{meta}</div>
                  </div>
                  <span className={cn('text-[12px]', tone.split(' ')[1])}>{t(word)}</span>
                  {managed && s.editable && provider && cwd && (
                    <>
                      <Switch
                        checked={enabled}
                        disabled={mutating}
                        aria-label={s.name}
                        onCheckedChange={(next) =>
                          void mutate(cwd, provider, { action: 'toggle', name: s.name, enabled: next })
                        }
                      />
                      <button
                        type="button"
                        aria-label={t('Remove')}
                        title={t('Remove')}
                        disabled={mutating}
                        onClick={() => void mutate(cwd, provider, { action: 'remove', name: s.name })}
                        className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-40"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </>
                  )}
                  {!managed &&
                    s.status === 'needs-auth' &&
                    (signing ? (
                      <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                        <Spinner className="size-3.5" />
                        {t('Waiting for the browser…')}
                      </span>
                    ) : (
                      <Button size="sm" onClick={() => cwd && signIn(cwd, provider, s.name)}>
                        {t('Sign in')}
                      </Button>
                    ))}
                </div>
              )
            })}
          </div>
        )}
        <p className="text-[13px] leading-[19px] text-muted-foreground">
          {managed
            ? t('Changes apply on the next conversation or idle session.')
            : t('A server signed in to is there for conversations started after: start a new one to use it.')}
        </p>
      </div>
    </Modal>
  )
}
