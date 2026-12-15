// What the frame does for the whole app, in the page:
//
// - launching (and switching host) opens the workspace open last; with
//   nothing to open, the new conversation opens by itself. A conversation's
//   own window opens that conversation
// - `aries://prompt?text=&workspace=` links open as a draft, never sent
//   and the draft on screen can be copied as one
// - the Mac kept awake while its agents run
// - the fonts and text size the settings name (`fontFamily`,
//   `monoFontFamily`, `fontSize`)
// - ⌘Q asks twice, the hint over the middle of the window
// - the page's errors in the app's own log

import { create } from 'zustand'
import { t } from '@/i18n'
import { isRunning } from '@aries/core/model'
import { registerCommands } from '@/lib/registry'
import { isMainWindow, ownConversation } from '@/lib/window'
import { draftAgent, notify, openAgent, openWorkspace, setDraft, showNewWorkspace, showPage, useApp } from '@/store/app'
import { updateSettings, useSettings } from '@/store/settings'
import { openReportIssue } from './Feedback'

const bridge = typeof window !== 'undefined' ? window.aries : undefined

// ---------------------------------------------------------------------------
// The workspace open last

const LAST_OPEN = 'aries.lastOpen'

interface LastOpen {
  workspace?: string
  agent?: string
}

function readLastOpen(): LastOpen {
  try {
    return JSON.parse(localStorage.getItem(LAST_OPEN) ?? '{}') as LastOpen
  } catch {
    return {}
  }
}

/** Whether the workspace open last was looked for since the lists came. */
let restored = false

function restoreLastOpen(): void {
  restored = true
  const { workspaces, agents } = useApp.getState()
  if (ownConversation) {
    const own = agents[ownConversation]
    if (own?.workspaceId && !own.archived) openAgent(own.id)
    else showNewWorkspace()
    return
  }
  const last = readLastOpen()
  if (last.workspace && workspaces[last.workspace] && !workspaces[last.workspace].archiving) {
    const agent = last.agent ? agents[last.agent] : undefined
    if (agent && agent.workspaceId === last.workspace && !agent.archived) openAgent(agent.id)
    else openWorkspace(last.workspace)
    return
  }
  showNewWorkspace()
}

function watchHome(): void {
  useApp.subscribe((state, before) => {
    // Kept as it changes.
    if (isMainWindow && state.view !== before.view && state.view.kind === 'workspace') {
      localStorage.setItem(LAST_OPEN, JSON.stringify({ workspace: state.view.workspaceId, agent: state.view.agentId }))
    }
    // A host switched to: its lists come anew, and what was open there last opens.
    if (!state.loaded && before.loaded && state.view.kind === 'home') restored = false
    if (state.view.kind !== 'home' || !state.loaded) return
    // Once the lists are known, Home is the new conversation: it opens by itself, no press asked for.
    if (!restored) restoreLastOpen()
    else showNewWorkspace()
  })
}

// ---------------------------------------------------------------------------
// Prompt links

/** The most characters a link puts in a draft. */
export const MAX_PROMPT_CHARS = 4000
const MAX_LINK_BYTES = 16 * 1024

export interface PromptLink {
  text: string
  workspace?: string
}

/** Percent-decodes; a `+` is a space, as a web form encodes it. `null` for a broken escape or bytes that are not UTF-8. */
function decode(s: string): string | null {
  try {
    const bytes: number[] = []
    for (let i = 0; i < s.length;) {
      const c = s[i]
      if (c === '%') {
        const hex = s.slice(i + 1, i + 3)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null
        bytes.push(parseInt(hex, 16))
        i += 3
      } else if (c === '+') {
        bytes.push(32)
        i += 1
      } else {
        for (const b of new TextEncoder().encode(c)) bytes.push(b)
        i += 1
      }
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

/** Percent-encodes all but RFC 3986's unreserved characters. */
function encode(s: string): string {
  let out = ''
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    out += /[A-Za-z0-9\-_.~]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

/** The text as a draft takes it: plain lines, no control characters but tabs, at most `MAX_PROMPT_CHARS`. */
function clean(text: string): string {
  return (
    [...text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')]
      // oxlint-disable-next-line no-control-regex -- control characters are what is taken out
      .filter((c) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(c))
      .slice(0, MAX_PROMPT_CHARS)
      .join('')
  )
}

/** Reads `aries://prompt?text=…&workspace=…`; `null` when it is not one or has no text. */
export function parsePromptLink(url: string): PromptLink | null {
  const prefix = 'aries://prompt'
  const trimmed = url.trim()
  if (!trimmed.startsWith(prefix)) return null
  let rest = trimmed.slice(prefix.length)
  if (rest.startsWith('/')) rest = rest.slice(1)
  let query = ''
  if (rest.startsWith('?')) query = rest.slice(1)
  else if (rest !== '' && !rest.startsWith('#')) return null
  query = query.split('#')[0]
  let text: string | null | undefined
  let workspace: string | null | undefined
  for (const pair of query.split('&')) {
    const at = pair.indexOf('=')
    const key = at < 0 ? pair : pair.slice(0, at)
    const value = at < 0 ? '' : pair.slice(at + 1)
    if (key === 'text' && text === undefined) text = decode(value)
    else if (key === 'workspace' && workspace === undefined) workspace = decode(value)
  }
  if (!text) return null
  const cleaned = clean(text)
  if (!cleaned.trim()) return null
  const ws = workspace?.trim()
  return ws ? { text: cleaned, workspace: ws } : { text: cleaned }
}

/** The link for `text` (and `workspace`); `null` with no text or more than a link carries. */
export function formatPromptLink(text: string, workspace?: string): string | null {
  const t = text.replace(/\r\n/g, '\n')
  if (!t.trim() || [...t].length > MAX_PROMPT_CHARS) return null
  let link = `aries://prompt?text=${encode(t)}`
  if (workspace) link += `&workspace=${encode(workspace)}`
  return link.length <= MAX_LINK_BYTES ? link : null
}

let waiting: PromptLink | null = null

/** Opens `link` as a new draft: in its workspace when this host has it, else the open one, else a new workspace's. It only fills the composer. */
export function openPromptLink(link: PromptLink): void {
  const state = useApp.getState()
  if (!state.loaded) {
    // Navigating now would be undone by the workspace open last being opened.
    waiting = link
    return
  }
  const { view, workspaces, drafts, drafting } = state
  const current = view.kind === 'workspace' ? view.workspaceId : undefined
  const target = link.workspace && workspaces[link.workspace] ? link.workspace : current
  const append = (key: string) => {
    const was = (drafts[key] ?? '').trim()
    setDraft(key, was ? `${(drafts[key] ?? '').trimEnd()}\n\n${link.text}` : link.text)
  }
  if (target) {
    if (!(view.kind === 'workspace' && view.workspaceId === target && drafting === target)) {
      setDraft(`new:${target}`, '')
      draftAgent(target)
    }
    append(`new:${target}`)
  } else {
    if (view.kind !== 'new') {
      setDraft('new', '')
      showNewWorkspace()
    }
    append('new')
  }
  notify(t('Opened a prompt link as a draft. Review it, then send'))
}

/** The text of the draft on screen: a new agent's, or the open agent's unsent message. */
export function currentDraftText(): string {
  const { view, drafts, drafting } = useApp.getState()
  if (view.kind === 'new') return drafts.new ?? ''
  if (view.kind === 'workspace') {
    if (drafting === view.workspaceId || !view.agentId) return drafts[`new:${view.workspaceId}`] ?? ''
    return drafts[view.agentId] ?? ''
  }
  return ''
}

export function copyPromptLink(): void {
  const text = currentDraftText()
  if (!text.trim()) {
    notify(t('Write a draft first, then copy its link'))
    return
  }
  const view = useApp.getState().view
  const link = formatPromptLink(text, view.kind === 'workspace' ? view.workspaceId : undefined)
  if (!link) {
    notify(t('This draft is too long for a link'))
    return
  }
  void navigator.clipboard.writeText(link)
  notify(t('Prompt link copied'))
}

// ---------------------------------------------------------------------------
// ⌘Q twice

export const useQuitHint = create<{ hint: string | null }>(() => ({ hint: null }))
let hintTimer: ReturnType<typeof setTimeout> | undefined

/** Quits when asked again while the hint shows; else shows it for two seconds. */
export function requestQuit(): void {
  if (useQuitHint.getState().hint) {
    bridge?.quit()
    return
  }
  useQuitHint.setState({ hint: 'Press ⌘Q again to quit Aries' })
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => useQuitHint.setState({ hint: null }), 2000)
}

// ---------------------------------------------------------------------------
// Fonts

/** A font setting as typed: the first family of a comma list, without quotes. */
export function fontName(typed: string): string {
  return (typed.split(',')[0] ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
}

/** The text size as set: within what the layout holds, in half points. */
export const fontSizeOf = (points: number): number => Math.round(Math.min(20, Math.max(11, points || 14)) * 2) / 2

function applyFonts(): void {
  const { fontFamily, monoFontFamily, fontSize } = useSettings.getState()
  const root = document.documentElement.style
  const ui = fontName(fontFamily)
  const mono = fontName(monoFontFamily)
  if (ui) root.setProperty('--font-sans', `"${ui}", -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`)
  else root.removeProperty('--font-sans')
  if (mono) root.setProperty('--font-mono', `"${mono}", ui-monospace, Menlo, monospace`)
  else root.removeProperty('--font-mono')
  // The interface's text, and what is sized with it, scales from 14 points:
  // the window's own page zoom, not CSS `zoom`, which menus and popovers
  // (placed in the page's unzoomed pixels) would land beside their buttons.
  root.removeProperty('zoom')
  bridge?.setZoom?.(fontSizeOf(fontSize) / 14)
}

/** ⌘+, ⌘- and ⌘0 (View › Zoom In, Zoom Out, Actual Size): the text size, a point at a time. */
const textSize = (by: number | null) => () => {
  const { fontSize } = useSettings.getState()
  updateSettings({ fontSize: by === null ? 14 : fontSizeOf(fontSize + by) })
}

/** The font of code, terminals and numbers, as the settings name it (else Menlo). */
export const monoFont = (): string => fontName(useSettings.getState().monoFontFamily) || 'Menlo'

/** What a name alone says of a font: whether it is one for code. */
export function looksFixed(name: string): boolean {
  const n = name.toLowerCase()
  return ['mono', 'code', 'courier', 'menlo', 'monaco', 'consol', 'terminal', 'fixed'].some((w) => n.includes(w))
}

/** The font families installed on this Mac, by name, for the settings' font pickers. */
export async function fontFamilies(): Promise<{ name: string; fixed: boolean }[]> {
  const query = (window as unknown as { queryLocalFonts?: () => Promise<{ family: string }[]> }).queryLocalFonts
  let names: string[] = []
  try {
    if (query) names = (await query()).map((f) => f.family)
  } catch {}
  const unique = [...new Set(names.filter((n) => n && !n.startsWith('.')))].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  )
  return unique.map((name) => ({ name, fixed: looksFixed(name) }))
}

// ---------------------------------------------------------------------------

function start(): void {
  watchHome()

  // Prompt links, also the one that opened the app; one waiting for the lists opens once they come.
  bridge?.onOpenUrl?.((url) => {
    // aries://settings/<tab>: OpenSkydive asks for its key there.
    const settings = /^aries:\/\/settings\/?([a-z-]*)/i.exec(url.trim())
    if (settings) {
      showPage('settings', settings[1] ? { tab: settings[1].toLowerCase() } : undefined)
      return
    }
    const link = parsePromptLink(url)
    if (link) openPromptLink(link)
  })
  useApp.subscribe((state, before) => {
    if (state.loaded && !before.loaded && waiting) {
      const link = waiting
      waiting = null
      // After the workspace open last has been opened.
      setTimeout(() => openPromptLink(link), 0)
    }
  })

  if (isMainWindow) startAppWide()

  applyFonts()
  useSettings.subscribe((s, b) => {
    if (s.fontFamily !== b.fontFamily || s.monoFontFamily !== b.monoFontFamily || s.fontSize !== b.fontSize)
      applyFonts()
  })

  // The page's errors, kept.
  window.addEventListener('error', (e) => bridge?.log?.('ERROR', 'page', `${e.message} (${e.filename}:${e.lineno})`))
  window.addEventListener('unhandledrejection', (e) =>
    bridge?.log?.('ERROR', 'page', `unhandled: ${String((e.reason as Error)?.stack ?? e.reason)}`),
  )
  useApp.subscribe((s, b) => {
    if (s.conn.status !== b.conn.status) {
      const why = 'error' in s.conn && s.conn.error ? `: ${s.conn.error}` : ''
      bridge?.log?.(s.conn.status === 'closed' ? 'WARN' : 'INFO', 'connection', `${s.conn.status}${why}`)
    }
  })
}

/** What the main process is told once for the whole app, not by each window. */
function startAppWide(): void {
  // Awake while an agent of this Mac's runs, as the settings say (the lid closed too: the app decides by the power).
  let last: string | undefined
  let lastLid: string | undefined
  const awake = () => {
    const { keepAwake: mode, lidAwake, lidWhen } = useSettings.getState()
    const busy = Object.values(useApp.getState().agents).some(isRunning)
    const want = busy ? mode : 'off'
    if (want !== last) {
      last = want
      bridge?.setKeepAwake?.(want)
    }
    // With the lid closed: while agents run, or the whole time, as its setting says.
    const lidWanted = busy || lidWhen !== 'running'
    const lid = `${lidAwake}:${lidWanted}`
    if (lid !== lastLid) {
      lastLid = lid
      bridge?.setLidAwake?.(lidAwake ?? 'off', lidWanted)
    }
  }
  useApp.subscribe((s, b) => s.agents !== b.agents && awake())
  useSettings.subscribe(awake)

  // How often the app looks for an update of itself, as the settings say.
  const updateMinutes = { '5m': 5, hour: 60, day: 24 * 60, manual: 0 } as const
  const tellEvery = () => bridge?.updates?.setEvery?.(updateMinutes[useSettings.getState().updateEvery ?? '5m'])
  tellEvery()
  useSettings.subscribe((s, b) => s.updateEvery !== b.updateEvery && tellEvery())
  awake()
}

registerCommands([
  { id: 'app.quit', label: 'Quit Aries', group: 'Actions', run: requestQuit },
  {
    id: 'text.larger',
    label: 'Zoom In',
    group: 'View',
    keywords: ['text', 'font', 'bigger'],
    shortcut: '⌘+',
    run: textSize(1),
  },
  {
    id: 'text.smaller',
    label: 'Zoom Out',
    group: 'View',
    keywords: ['text', 'font', 'smaller'],
    shortcut: '⌘-',
    run: textSize(-1),
  },
  {
    id: 'text.reset',
    label: 'Actual Size',
    group: 'View',
    keywords: ['text', 'font', 'zoom'],
    shortcut: '⌘0',
    run: textSize(null),
  },
  {
    id: 'feedback.open',
    label: 'Report an issue',
    group: 'Help',
    keywords: ['bug', 'feedback', 'issue'],
    run: openReportIssue,
  },
  {
    id: 'prompt.copyLink',
    label: 'Copy prompt link',
    group: 'Actions',
    keywords: ['share', 'draft', 'url'],
    when: () => !!currentDraftText().trim(),
    run: copyPromptLink,
  },
])

if (typeof window !== 'undefined' && typeof document !== 'undefined') start()
