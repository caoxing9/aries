// What the composer does besides typing:
// Claude Code's interactive commands done Aries's way, another
// conversation's words for a message that mentions it, Escape (stop, hold
// the queue, take it back, take the last message back), a queued message
// edited or sent now, dictation, and the keyboard to the composer on
// screen.

import { t, tf } from '@/i18n'
import { type Agent, isRunning, providerFamily } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { useRegistry } from '@/lib/registry'
import { client, draftAgent, notify, setDraft, showPage, stopAgent, useApp } from '@/store/app'
import { type SendBehavior, useSettings } from '@/store/settings'
import { openFile } from '../terminal/files'
import { createTerminal, sendInput, useTerminals } from '../terminal/terminals'
import { attachmentsOf, deliver, holdQueue, putAttachments, rewind, useConversation } from '../conversation/store'
import type { Queued } from '@aries/core/conversation'
import { onThisMac, useComposerUi } from './attach'
import { CONVERSATION, isImageName, type Part, prependPartsSpec, segments, setTextSpec } from './doc'
import { edit, stateOf, viewOf } from './editor'
import { OPEN_MODE_MENU, OPEN_MODEL_PICKER } from './ModelPicker'
import { type Native, terminalLine } from '@aries/core/slash'
import {
  openDelegateDialog,
  openHandoffDialog,
  openReviewDialog,
  openSideChatDialog,
  spawnSideChat,
} from '../orchestration'
import { openMcp } from './Mcp'

// ---------------------------------------------------------------------------
// Commands Aries does itself

/** `/status`: the computer, its service, and the agent's model and mode. */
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

/** Runs one of Claude Code's interactive commands Aries's way. */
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
      // AGENTS.md, which every agent reads; else GEMINI.md or CLAUDE.md when the project uses one.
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
      } catch {
        // Unknown: the one every agent reads.
      }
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
      // This Mac's: a Terminal window in the project. Another computer's: a terminal of its service.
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

// ---------------------------------------------------------------------------
// Other conversations, mentioned

/** Another conversation's words, for a message that mentions it: its last messages, and where its record is. */
export function conversationContext(agentId: string): string | null {
  const a = useApp.getState().agents[agentId]
  if (!a) return null
  const items = useApp.getState().timelines[agentId]?.items ?? []
  const lines = items
    .filter(
      (i): i is Extract<Item, { kind: 'user' | 'assistant' }> =>
        (i.kind === 'user' || i.kind === 'assistant') && !!i.text.trim(),
    )
    .slice(-12)
    .map((i) => {
      const text = i.text.trim()
      const cut = Array.from(text).slice(0, 1200).join('')
      return `[${i.kind}] ${cut}${cut.length < text.length ? '…' : ''}`
    })
  let record: string | null = null
  if (a.sessionId) {
    if (a.provider === 'claude') {
      const folder = a.cwd.replace(/[^A-Za-z0-9]/g, '-')
      record = `~/.claude/projects/${folder}/${a.sessionId}.jsonl (Claude Code's record, one JSON object a line)`
    } else if (a.provider === 'codex')
      record = `the file under ~/.codex/sessions whose name ends in ${a.sessionId}.jsonl (Codex's record)`
    else record = `session ${a.sessionId} of ${a.provider}`
  }
  let out = `--- The conversation "${a.title}" (${a.provider} in ${a.cwd}), which this message refers to:\n`
  out += lines.length ? `${lines.join('\n')}\n` : '(None of its messages are at hand here.)\n'
  if (record) out += `Its whole record: ${record}\n`
  return `${out}---`
}

/** The mention path of another conversation. */
export const conversationPath = (agentId: string): string => `${CONVERSATION}${agentId}`

// ---------------------------------------------------------------------------
// Escape, and taking messages back

const TWICE = 800
const escaped = new Map<string, number>()
/** Asked back while it worked: given back once it has stopped. */
const takingBack = new Set<string>()

function lastSent(agentId: string): Extract<Item, { kind: 'user' }> | undefined {
  const items = useApp.getState().timelines[agentId]?.items ?? []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user' && it.messageId && (it.text.trim() || it.images?.length)) return it
  }
  return undefined
}

/** A sent message written again: the conversation goes back to before it, its words (after what is typed) stand in the composer. */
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
  // Its pictures come back as chips of their own.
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

/** Watches for a conversation asked back while it worked to stop. */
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

/**
 * Escape in a conversation's composer, as Claude Code's: while the agent
 * runs it stops it, and what is queued waits instead of being sent; once
 * more, the queued messages come back into the composer. With nothing
 * queued, twice in a row takes the last message sent back.
 */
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
  // Attachments stand as chips in the text, which this would replace: they are sent or removed first.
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

/**
 * Queued message `id` back in the composer to be changed, ahead of what is
 * written there: its attachments wait again as chips where they stood.
 */
export function editQueued(agentId: string, id: string): void {
  const list = useConversation.getState().queues[agentId] ?? []
  const m = list.find((q) => q.id === id)
  if (!m) return
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q) => q.id !== id) },
  }))
  putMessageBack(agentId, m)
}

/**
 * A message back in composer `agentId`, to change and send again (a queued
 * one taken back, a sent one edited): its words, each picture and file a
 * chip where its `[name]` stood (any not named, after), before what is
 * typed there already.
 */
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
  // Its words, each chip where its `[name]` stood; any not named, after.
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
  // The chips first in the document, then their attachments: the store's sync finds them there.
  edit(agentId, (st) => prependPartsSpec(st, parts), useApp.getState().drafts[agentId] ?? '')
  if (made.length)
    useConversation.setState((s) => ({
      attachments: { ...s.attachments, [agentId]: [...(s.attachments[agentId] ?? []), ...made] },
    }))
  viewOf(agentId)?.focus()
}

/** Queued message `id` into the running turn now. */
export function steerQueued(agentId: string, id: string): void {
  const m = (useConversation.getState().queues[agentId] ?? []).find((q) => q.id === id)
  if (!m) return
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q) => q.id !== id) },
  }))
  const agent = useApp.getState().agents[agentId]
  void deliver(agentId, m.text, m.images, m.attachments, agent && isRunning(agent) ? 'steer' : undefined)
}

export function unqueue(agentId: string, id: string): void {
  useConversation.setState((s) => ({
    queues: { ...s.queues, [agentId]: (s.queues[agentId] ?? []).filter((q: Queued) => q.id !== id) },
  }))
}

/** ⇧⌘Return: the other way from the setting (queued where Return steers or interrupts; into the turn where it queues). */
export function invertedBehavior(): SendBehavior {
  return useSettings.getState().sendBehavior === 'queue' ? 'steer' : 'queue'
}

// ---------------------------------------------------------------------------
// The composer on screen

/** The keyboard to the composer on screen (⌘L), once it is there. */
export function focusShown(): void {
  setTimeout(() => {
    const key = useComposerUi.getState().shown
    if (key) viewOf(key)?.focus()
  }, 80)
}

/** A message of the conversation attached as context: its words, quoted, at the top of the composer. */
export function attachAsContext(agentId: string, message: string): void {
  const body = message.trim()
  if (!body) return
  const quote = body
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')
  edit(
    agentId,
    (st) => {
      const empty = !st.doc.toString().replaceAll('￼', '').trim() && !st.doc.toString().includes('￼')
      const insert = `${quote}\n`
      return {
        changes: { from: 0, to: empty ? st.doc.length : 0, insert },
        selection: { anchor: empty ? insert.length : st.doc.length + insert.length },
        scrollIntoView: true,
      }
    },
    useApp.getState().drafts[agentId] ?? '',
  )
  viewOf(agentId)?.focus()
}

/** Replaces composer `key`'s text, its chips gone (the draft given back as text). */
export function setComposerText(key: string, text: string): void {
  edit(key, (st) => setTextSpec(st, text), text)
}

export const composerState = stateOf
