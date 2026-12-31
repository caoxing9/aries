import { t, tf } from '@/i18n'
import { type Agent, isRunning, providerFamily } from '@aries/core/model'
import { conversationContext as contextOf } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { useRegistry } from '@/lib/registry'
import { client, draftAgent, notify, setDraft, showPage, stopAgent, useApp } from '@/store/app'
import { type SendBehavior, useSettings } from '@/store/settings'
import { openFile } from '../terminal/files'
import { createTerminal, sendInput, useTerminals } from '../terminal/terminals'
import { attachmentsOf, deliver, holdQueue, putAttachments, rewind, useConversation } from '../conversation/store'
import type { Queued } from '@aries/core/conversation'
import { onThisMac, useComposerUi } from './attach'
import { isImageName, type Part, prependPartsSpec, segments } from './doc'
import { edit, viewOf } from './editor'
import { OPEN_MODE_MENU, OPEN_MODEL_PICKER } from './ModelPicker'
import { type Native, terminalLine } from '@aries/core/slash'
import {
  openDelegateDialog,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  spawnShortcutReview,
  spawnSideChat,
} from '../orchestration'
import { openMcp } from './Mcp'

function statusWords(agent: Agent | undefined, draft?: { provider: string; model?: string; modeId?: string }): string {
  const conn = useApp.getState().conn
  const host = conn.status === 'open' ? `${conn.hostname} · ${tf('service {}', conn.version)}` : t('Not connected')
  const c = agent ?? draft
  return [host, c?.model ?? c?.provider ?? '', c?.modeId ?? ''].filter(Boolean).join(' · ')
}

function runCommand(id: string): void {
  useRegistry
    .getState()
    .commands.find((c) => c.id === id)
    ?.run()
}

export async function runNative(
  n: Native,
  agent: Agent | undefined,
  cwd: string | undefined,
  draft?: { provider: string; model?: string; modeId?: string },
): Promise<void> {
  switch (n.kind) {
    case 'model':
      window.dispatchEvent(new Event(OPEN_MODEL_PICKER))
      return
    case 'permissions':
      window.dispatchEvent(new Event(OPEN_MODE_MENU))
      return
    case 'clear':
      if (agent?.workspaceId) draftAgent(agent.workspaceId)
      return
    case 'resume':
      showPage('history')
      return
    case 'usage':
      showPage('usage')
      return
    case 'status':
      notify(statusWords(agent, draft))
      return
    case 'config':
      runCommand('settings.open')
      return
    case 'memory': {
      if (!cwd) {
        notify(t('Open a workspace to run it in a terminal'))
        return
      }
      let name = 'AGENTS.md'
      try {
        const p = await client.request('file_explorer_request', { cwd, path: '.', mode: 'list' })
        const raw = (p.directory as { entries?: unknown } | undefined)?.entries
        const names = (Array.isArray(raw) ? raw : []).map((e) => String((e as { name?: string }).name ?? ''))
        const fam = providerFamily(agent?.provider ?? draft?.provider ?? '', useApp.getState().providers)
        if (!names.includes('AGENTS.md')) {
          if ((fam === 'antigravity' || fam === 'gemini') && names.includes('GEMINI.md')) name = 'GEMINI.md'
          else if (names.includes('CLAUDE.md')) name = 'CLAUDE.md'
          else if (names.includes('GEMINI.md')) name = 'GEMINI.md'
        }
      } catch {}
      openFile(cwd, name)
      return
    }
    case 'mcp':
      if (!cwd) notify(t('Open a workspace to see its MCP servers'))
      else openMcp(cwd, agent?.provider ?? draft?.provider)
      return
    case 'btw':
      if (!agent) {
        notify(t('Start a conversation first to open a side chat'))
        return
      }
      if (n.prompt) void spawnSideChat(agent, n.prompt)
      else openSideChatDialog(agent, '')
      return
    case 'review':
      if (!agent) {
        notify(t('Start a conversation first to review changes'))
        return
      }
      void spawnShortcutReview(agent, n.prompt)
      return
    case 'handoff':
      if (!agent) {
        notify(t('Start a conversation first to hand off'))
        return
      }
      openHandoffDialog(agent)
      return
    case 'delegate':
      if (!agent) {
        notify(t('Start a conversation first to delegate a subtask'))
        return
      }
      openDelegateDialog(agent, n.prompt ?? '')
      return
    case 'review-with':
      if (!agent) {
        notify(t('Start a conversation first to review changes'))
        return
      }
      openReviewDialog(agent, n.prompt ?? '')
      return
    case 'terminal': {
      const workspace = agent?.workspaceId ? useApp.getState().workspaces[agent.workspaceId] : undefined
      if (onThisMac() && window.aries.composer) {
        if (!cwd) notify(t('Open a workspace to run it in a terminal'))
        else void window.aries.composer.runInTerminal(cwd, n.command)
        return
      }
      if (!workspace) {
        notify(t('Open a workspace to run it in a terminal'))
        return
      }
      const before = new Set((useTerminals.getState().lists[workspace.directory] ?? []).map((x) => x.id))
      await createTerminal(workspace)
      const id = useTerminals.getState().active[workspace.directory]
      if (id && !before.has(id)) setTimeout(() => sendInput(id, terminalLine(n.command)), 400)
      return
    }
  }
}

export function conversationContext(agentId: string): string | null {
  const { agents, timelines } = useApp.getState()
  const a = agents[agentId]
  return a ? contextOf(a, timelines[agentId]?.items ?? []) : null
}

const TWICE = 800
const escaped = new Map<string, number>()
const takingBack = new Set<string>()

function lastSent(agentId: string): Extract<Item, { kind: 'user' }> | undefined {
  const { items = [], earlier } = useApp.getState().timelines[agentId] ?? {}
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user' && it.messageId && (it.text.trim() || it.images?.length)) return it
  }
  return earlier?.user?.messageId ? earlier.user : undefined
}

async function giveBack(agent: Agent, item: Extract<Item, { kind: 'user' }>): Promise<void> {
  if (!item.messageId) return
  if (attachmentsOf(agent.id).some((a) => a.kind === 'file')) {
    notify(t('A file is waiting in the composer: send or remove it first'))
    return
  }
  if (!(await rewind(agent.id, item.messageId, 'conversation'))) return
  const pictures = item.images ?? []
  const text = pictures.length
    ? segments(item.text)
        .map((s) => ('chip' in s ? (isImageName(s.chip) ? '' : `[${s.chip}]`) : s.text))
        .join('')
        .trim()
    : item.text
  const draft = useApp.getState().drafts[agent.id] ?? ''
  setDraft(agent.id, draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text)
  if (pictures.length) {
    setTimeout(
      () =>
        putAttachments(
          agent.id,
          pictures.flatMap((url, i) => {
            const m = /^data:([^;]+);base64,(.*)$/.exec(url)
            if (!m) return []
            const ext = m[1].split('/')[1] ?? 'png'
            return [
              {
                id: crypto.randomUUID(),
                kind: 'image' as const,
                name: `image-${i + 1}.${ext}`,
                mime: m[1],
                data: m[2],
                url,
              },
            ]
          }),
        ),
      30,
    )
  }
}

useApp.subscribe((s, prev) => {
  if (s.agents === prev.agents || !takingBack.size) return
  for (const id of [...takingBack]) {
    const a = s.agents[id]
    if (!a || isRunning(a)) continue
    takingBack.delete(id)
    const item = lastSent(id)
    if (item) void giveBack(a, item)
  }
})

export function escapeComposer(agent: Agent): boolean {
  const queued = useConversation.getState().queues[agent.id] ?? []
  const now = Date.now()
  const again = now - (escaped.get(agent.id) ?? 0) < TWICE
  if (again) escaped.delete(agent.id)
  else escaped.set(agent.id, now)
  if (isRunning(agent)) {
    if (queued.length) holdQueue(agent.id, true)
    else if (again) takingBack.add(agent.id)
    stopAgent(agent.id)
    return true
  }
  if (!queued.length) {
    if (again) {
      const item = lastSent(agent.id)
      if (item) void giveBack(agent, item)
    } else if (lastSent(agent.id)) notify(t('Esc again to take your last message back'))
    return true
  }
  if (attachmentsOf(agent.id).length || queued.some((m) => m.images.length || m.attachments.length)) return true
  useConversation.setState((s) => {
    const { [agent.id]: _q, ...queues } = s.queues
    return { queues, held: { ...s.held, [agent.id]: false } }
  })
  let text = queued.map((m) => m.text).join('\n')
  const draft = useApp.getState().drafts[agent.id] ?? ''
  if (draft.trim()) text += `\n${draft}`
  setDraft(agent.id, text)
  return true
}

export function editQueued(agentId: string, id: string): void {
  const list = useConversation.getState().queues[agentId] ?? []
  const m = list.find((q) => q.id === id)
  if (!m) return
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q) => q.id !== id) },
  }))
  putMessageBack(agentId, m)
}

export function putMessageBack(agentId: string, m: Pick<Queued, 'text' | 'images' | 'attachments'>): void {
  const chips: Extract<Part, { chip: unknown }>['chip'][] = []
  const made = [
    ...m.images.map((i) => {
      const a = {
        id: crypto.randomUUID(),
        kind: 'image' as const,
        name: i.name,
        mime: i.mime,
        data: i.data,
        url: `data:${i.mime};base64,${i.data}`,
      }
      chips.push({ kind: 'attachment', id: a.id, type: 'image', name: a.name, mime: a.mime })
      return a
    }),
    ...m.attachments.map((f) => {
      const a = {
        id: crypto.randomUUID(),
        kind: 'file' as const,
        name: String(f.fileName ?? 'file'),
        mime: String(f.mimeType ?? ''),
        size: Number(f.size ?? 0),
        status: 'ready' as const,
        file: f,
      }
      chips.push({ kind: 'attachment', id: a.id, type: 'file', name: a.name, mime: a.mime })
      return a
    }),
  ]
  const parts: Part[] = []
  for (const s of segments(m.text)) {
    if ('text' in s) parts.push({ text: s.text })
    else {
      const i = chips.findIndex((c) => c.name.replace(/[[\]\n]/g, ' ').trim() === s.chip)
      if (i >= 0) parts.push({ chip: chips.splice(i, 1)[0] })
      else parts.push({ text: `[${s.chip}]` })
    }
  }
  chips.forEach((chip) => parts.push({ chip }))
  edit(agentId, (st) => prependPartsSpec(st, parts), useApp.getState().drafts[agentId] ?? '')
  if (made.length)
    useConversation.setState((s) => ({
      attachments: { ...s.attachments, [agentId]: [...(s.attachments[agentId] ?? []), ...made] },
    }))
  viewOf(agentId)?.focus()
}

export function steerQueued(agentId: string, id: string): void {
  const m = (useConversation.getState().queues[agentId] ?? []).find((q) => q.id === id)
  if (!m) return
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q) => q.id !== id) },
  }))
  const agent = useApp.getState().agents[agentId]
  void deliver(agentId, m.text, m.images, m.attachments, agent && isRunning(agent) ? 'steer' : undefined)
}

export function steerFirstQueued(agentId: string): boolean {
  const first = useConversation.getState().queues[agentId]?.[0]
  if (!first) return false
  steerQueued(agentId, first.id)
  return true
}

export function unqueue(agentId: string, id: string): void {
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q: Queued) => q.id !== id) },
  }))
}

export function invertedBehavior(now: SendBehavior = useSettings.getState().sendBehavior): SendBehavior {
  return now === 'queue' ? 'steer' : 'queue'
}

export function focusShown(): void {
  setTimeout(() => {
    const key = useComposerUi.getState().shown
    if (key) viewOf(key)?.focus()
  }, 80)
}
