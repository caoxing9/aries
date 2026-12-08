import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { ChevronDown, CircleAlert, Plus, RefreshCw, SquareTerminal, X } from 'lucide-react'
import { t } from '@/i18n'
import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Empty as UIEmpty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import type { Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useLayout } from '@/store/layout'
import {
  askTerminalFocus,
  attachScreen,
  createTerminal,
  killTerminal,
  sendInput,
  sendResize,
  showTerminal,
  type TerminalInfo,
  useTerminals,
  watchTerminals,
} from './terminals'
import { darkQuery, terminalTheme } from './xtermTheme'
import { WorkingMark } from '@/features/shell/Mark'

/** Typing goes somewhere else already (the message box): the terminal does not take it. */
function typingElsewhere(host: HTMLElement): boolean {
  const el = document.activeElement as HTMLElement | null
  // Another terminal of the panel (its xterm's textarea): the one shown now takes over.
  if (!el || el === document.body || host.contains(el) || el.closest('[data-panel="terminal"]')) return false
  return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable
}

/** One terminal's screen: an xterm attached to the service's terminal while shown. */
function Screen({ id, active }: { id: string; active: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const term = useRef<{ term: Terminal; fit: () => void } | null>(null)
  const focusAsked = useTerminals((s) => s.focusAsked)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const t = new Terminal({
      // 13 pt in the code font, 18 pt lines, a block cursor; a prompt's Nerd Font icons from the bundled symbols.
      fontFamily: 'Menlo, "SF Mono", ui-monospace, Monaco, "Symbols Nerd Font Mono", monospace',
      fontSize: 13,
      lineHeight: 18 / 13,
      cursorBlink: false,
      cursorStyle: 'block',
      scrollback: 5000,
      allowTransparency: false,
      macOptionClickForcesSelection: true,
      theme: terminalTheme(),
    })
    const fitAddon = new FitAddon()
    t.loadAddon(fitAddon)
    t.loadAddon(new WebLinksAddon((_event, uri) => void window.aries.openExternal(uri)))
    t.open(el)
    // ⌘K clears the screen, as in Terminal.app.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'k') {
        t.clear()
        return false
      }
      return true
    })
    const fit = () => {
      // Not laid out (the panel closing): nothing to measure.
      if (!el.isConnected || el.clientWidth === 0 || el.clientHeight === 0) return
      try {
        fitAddon.fit()
      } catch {}
    }
    term.current = { term: t, fit }
    fit()
    const detach = attachScreen(id, {
      write: (data, reset) => {
        if (reset) t.reset()
        if (data) t.write(data)
      },
    })
    sendResize(id, t.cols, t.rows)
    const input = t.onData((data) => sendInput(id, data))
    const resized = t.onResize(({ cols, rows }) => sendResize(id, cols, rows))
    // Fitted once the size settles, not on every frame of a drag: each new
    // size tells the shell, which draws its prompt again each time (a
    // column of prompts left behind in the scrollback).
    let frame = 0
    let settle: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      clearTimeout(settle)
      settle = setTimeout(() => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(fit)
      }, 120)
    })
    observer.observe(el)
    const retheme = () => {
      t.options.theme = terminalTheme()
    }
    darkQuery.addEventListener('change', retheme)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(settle)
      observer.disconnect()
      darkQuery.removeEventListener('change', retheme)
      input.dispose()
      resized.dispose()
      detach()
      t.dispose()
      term.current = null
    }
  }, [id])

  useEffect(() => {
    if (!active || !term.current || !host.current) return
    term.current.fit()
    // Summoned by its key: the keyboard comes here, even from the composer; else only when free.
    if (focusAsked) askTerminalFocus(false)
    if (focusAsked || !typingElsewhere(host.current)) term.current.term.focus()
  }, [active, focusAsked])

  return (
    <div
      className={cn('absolute inset-0 p-3', !active && 'pointer-events-none invisible')}
      data-terminal={id}
      aria-hidden={!active}
    >
      <div ref={host} className="h-full w-full" />
    </div>
  )
}

/** A terminal in the panel's strip: its title, and × to end it. */
function Tab({
  cwd,
  terminal,
  active,
  onClose,
}: {
  cwd: string
  terminal: TerminalInfo
  active: boolean
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  const label = terminal.title ?? t(terminal.label)
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      onClick={() => showTerminal(cwd, terminal.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          showTerminal(cwd, terminal.id)
        }
      }}
      onAuxClick={(e) => e.button === 1 && onClose()}
      className={cn(
        'flex h-[26px] max-w-[220px] min-w-0 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2 outline-none transition-colors',
        'hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40',
        active && 'bg-foreground/[0.06]',
      )}
      title={label}
    >
      <SquareTerminal className="size-[13px] shrink-0 text-muted-foreground" />
      <span className={cn('min-w-0 truncate text-[12px]', active ? 'text-foreground' : 'text-muted-foreground')}>
        {label}
      </span>
      <button
        type="button"
        aria-label={t('Close terminal')}
        title={t('Close terminal')}
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
        className="flex size-[18px] shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/[0.08]"
      >
        <X className="size-[11px]" />
      </button>
    </div>
  )
}

function Empty({ workspace, error }: { workspace: Workspace; error?: string }) {
  const creating = useTerminals((s) => s.creating[workspace.directory])
  return (
    <UIEmpty className="h-full gap-3 px-6">
      <EmptyHeader className="gap-1.5">
        <EmptyMedia variant="icon">
          {error ? <CircleAlert className="text-destructive" /> : <SquareTerminal />}
        </EmptyMedia>
        <EmptyTitle className="text-[13px]">
          {error ? t('Could not load the terminals') : t('No terminal open')}
        </EmptyTitle>
        <EmptyDescription className="text-[12.5px]">
          {error ?? t('A shell in this workspace’s folder, kept running while you work elsewhere.')}
        </EmptyDescription>
      </EmptyHeader>
      <Button size="sm" variant="outline" disabled={creating} onClick={() => void createTerminal(workspace)}>
        {creating ? <WorkingMark /> : error ? <RefreshCw /> : <Plus />}
        {error ? t('Try again') : t('New terminal')}
      </Button>
    </UIEmpty>
  )
}

/** The bottom panel: the workspace's terminals as tabs, one screen shown. */
export function TerminalPanel({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const list = useTerminals((s) => s.lists[cwd])
  const active = useTerminals((s) => s.active[cwd])
  const creating = useTerminals((s) => s.creating[cwd])
  const error = useTerminals((s) => s.errors[cwd])
  const opened = useRef(false)

  useEffect(() => {
    opened.current = false
    return watchTerminals(workspace)
    // The workspace's directory is what its terminals are under.
  }, [cwd, workspace.id])

  // Opening the panel on a workspace with no terminal starts one.
  useEffect(() => {
    if (!list || opened.current) return
    opened.current = true
    if (list.length === 0 && !error) void createTerminal(workspace)
  }, [list, error, workspace])

  const close = (id: string) => {
    // The last one closed: the panel goes too.
    if (list?.length === 1) useLayout.setState({ bottom: null })
    killTerminal(cwd, id)
  }

  return (
    <div className="flex h-full flex-col bg-background" data-panel="terminal">
      <div className="flex h-[34px] shrink-0 items-center gap-1 border-b border-border/60 pr-2 pl-3">
        <div
          role="tablist"
          aria-label={t('Terminal')}
          className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {list?.map((term) => (
            <Tab key={term.id} cwd={cwd} terminal={term} active={term.id === active} onClose={() => close(term.id)} />
          ))}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          title={t('New terminal  ⌃⇧`')}
          aria-label={t('New terminal')}
          disabled={creating}
          onClick={() => void createTerminal(workspace)}
        >
          {creating ? <WorkingMark className="size-4" /> : <Plus className="size-4" />}
        </Button>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          title={t('Hide terminal  ⌃`')}
          aria-label={t('Hide terminal')}
          onClick={() => useLayout.setState({ bottom: null })}
        >
          <ChevronDown className="size-4" />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {list === undefined ? (
          <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
            <WorkingMark className="size-3.5" />
            {t('Loading terminals…')}
          </div>
        ) : list.length === 0 ? (
          creating ? (
            <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
              <WorkingMark className="size-3.5" />
              {t('Starting a shell…')}
            </div>
          ) : (
            <Empty workspace={workspace} error={error} />
          )
        ) : (
          list.map((term) => <Screen key={term.id} id={term.id} active={term.id === active} />)
        )}
      </div>
    </div>
  )
}
