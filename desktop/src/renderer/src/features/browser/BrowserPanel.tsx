// The explorer's Browser page (NSH's `browser_view`): a web page beside
// the conversation, an address bar over it with back, forward, reload and
// the page in the default browser.

import { ChevronLeft, ChevronRight, ExternalLink, Globe, RotateCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { t } from '@/i18n'
import { PageEmpty } from '../artifacts/parts'
import { addressUrl, openInBrowser, useBrowser } from './store'

/** What of Electron's `<webview>` this page uses. */
interface Guest extends HTMLElement {
  loadURL(url: string): Promise<void>
  goBack(): void
  goForward(): void
  reload(): void
  canGoBack(): boolean
  canGoForward(): boolean
  getURL(): string
  getTitle(): string
}

function Nav({ label, enabled, onClick, children }: { label: string; enabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-disabled={!enabled}
      onClick={() => enabled && onClick()}
      className={
        'flex size-[26px] shrink-0 items-center justify-center rounded-md outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-[15px] ' +
        (enabled ? 'text-muted-foreground' : 'text-muted-foreground/45')
      }
    >
      {children}
    </button>
  )
}

export function BrowserPanel() {
  const source = useBrowser((s) => s.source)
  const asked = useBrowser((s) => s.asked)
  const url = useBrowser((s) => s.url)
  const canBack = useBrowser((s) => s.canBack)
  const canForward = useBrowser((s) => s.canForward)
  // The address as typed; the page's own while not being edited.
  const [typed, setTyped] = useState<string | null>(null)
  const guest = useRef<Guest | null>(null)
  const ready = useRef(false)
  const firstAsk = useRef(asked)

  // The guest tells where it is as it goes.
  useEffect(() => {
    const el = guest.current
    if (!el) return
    ready.current = false
    const said = () => {
      if (!ready.current) return
      useBrowser.setState({ url: el.getURL(), title: el.getTitle(), canBack: el.canGoBack(), canForward: el.canGoForward() })
    }
    const onReady = () => {
      ready.current = true
      said()
    }
    const start = () => useBrowser.setState({ loading: true })
    const stop = () => {
      useBrowser.setState({ loading: false })
      said()
    }
    el.addEventListener('dom-ready', onReady)
    el.addEventListener('did-navigate', said)
    el.addEventListener('did-navigate-in-page', said)
    el.addEventListener('page-title-updated', said)
    el.addEventListener('did-start-loading', start)
    el.addEventListener('did-stop-loading', stop)
    return () => {
      el.removeEventListener('dom-ready', onReady)
      el.removeEventListener('did-navigate', said)
      el.removeEventListener('did-navigate-in-page', said)
      el.removeEventListener('page-title-updated', said)
      el.removeEventListener('did-start-loading', start)
      el.removeEventListener('did-stop-loading', stop)
    }
  }, [!source])

  // An address asked for again (a link pressed, an address typed) loads it.
  useEffect(() => {
    if (asked === firstAsk.current) return
    if (guest.current && ready.current && source) void guest.current.loadURL(source).catch(() => {})
  }, [asked, source])

  const go = () => {
    const next = typed === null ? null : addressUrl(typed)
    if (next) openInBrowser(next)
    setTyped(null)
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-panel="browser">
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b px-2">
        <Nav label={t('Back')} enabled={canBack} onClick={() => guest.current?.goBack()}>
          <ChevronLeft />
        </Nav>
        <Nav label={t('Forward')} enabled={canForward} onClick={() => guest.current?.goForward()}>
          <ChevronRight />
        </Nav>
        <Nav label={t('Reload')} enabled={!!source} onClick={() => guest.current?.reload()}>
          <RotateCw />
        </Nav>
        <div className="mx-1 flex h-7 min-w-0 flex-1 items-center rounded-lg bg-muted px-2">
          <input
            aria-label={t('Search or type a URL')}
            className="selectable w-full min-w-0 bg-transparent text-[12px] text-foreground caret-primary outline-none placeholder:text-muted-foreground/70"
            value={typed ?? url}
            placeholder={t('Search or type a URL')}
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => setTyped(null)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') {
                e.preventDefault()
                go()
              } else if (e.key === 'Escape') {
                setTyped(null)
                e.currentTarget.blur()
              }
            }}
          />
        </div>
        <Nav label={t('Open in default browser')} enabled={!!url} onClick={() => void window.sophon.openExternal(useBrowser.getState().url)}>
          <ExternalLink />
        </Nav>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {source ? (
          <webview
            ref={(el) => {
              guest.current = el as unknown as Guest | null
            }}
            src={source}
            className="flex min-h-0 flex-1"
            // A guest of its own, kept only while the app runs.
            partition="browser"
          />
        ) : (
          <PageEmpty icon={<Globe />} title={t('Browser')} detail={t('Type an address, or open a link from a reply here.')} />
        )}
      </div>
    </div>
  )
}
