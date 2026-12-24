import { Check, Copy, Folder, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react'
import { createContext, isValidElement, memo, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { t } from '@/i18n'
import ReactMarkdown, { type Components, defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BundledLanguage, HighlighterGeneric, BundledTheme } from 'shiki'
import {
  isBarePullRequestLink,
  parsePullRequestUrl,
  type PullRequestRef,
  shortPullRequestLabel,
} from '@aries/core/github'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { type Settings, useSettings } from '@/store/settings'
import { openPullRequestInApp, useInbox, viewKey } from '../github/store'
import { openPath, openWebLink, showPathBeside, statPaths, useTimelineUi } from './store'
import { FileContextMenu } from './Cards'
import { colorOf, extOf, fileOf, fileOfLink, fileUrl, folderOf, isPath, isPicture, nameOf } from '@aries/core/text'
import { remarkNormalizePullRequestAutolinks } from './markdownLinks'

// One highlighter for the app, loaded on first use; a language is loaded
// the first time a block in it is shown.
let highlighter: Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> | null = null
const loaded = new Set<string>()

/** Settings › Appearance › Customize › Code block colours: each a light and a dark Shiki theme, and the block's own background when it has one. */
const CODE_THEMES = {
  github: {
    light: 'github-light-default',
    dark: 'github-dark-default',
    bg: null,
  },
  dracula: { light: 'dracula', dark: 'dracula', bg: '#282a36' },
  solarized: {
    light: 'solarized-light',
    dark: 'solarized-dark',
    bg: 'var(--code-solarized)',
  },
  nord: { light: 'nord', dark: 'nord', bg: '#2e3440' },
} as const satisfies Record<Settings['codeTheme'], { light: BundledTheme; dark: BundledTheme; bg: string | null }>
const themesLoaded = new Set<string>(['github-light-default', 'github-dark-default'])

async function highlight(code: string, lang: string, theme: Settings['codeTheme'] = 'github'): Promise<string | null> {
  const shiki = await import('shiki')
  highlighter ??= shiki.createHighlighter({
    themes: ['github-light-default', 'github-dark-default'],
    langs: [],
  })
  const h = await highlighter
  const pair = CODE_THEMES[theme] ?? CODE_THEMES.github
  for (const name of [pair.light, pair.dark]) {
    if (themesLoaded.has(name)) continue
    await h.loadTheme(name)
    themesLoaded.add(name)
  }
  const id = (shiki.bundledLanguagesAlias as Record<string, unknown>)[lang]
    ? lang
    : lang in shiki.bundledLanguages
      ? lang
      : null
  if (!id) return null
  if (!loaded.has(id)) {
    await h.loadLanguage(id as BundledLanguage)
    loaded.add(id)
  }
  return h.codeToHtml(code, {
    lang: id,
    themes: { light: pair.light, dark: pair.dark },
    defaultColor: 'light',
  })
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    },
    [],
  )
  return (
    <button
      type="button"
      title={t('Copy')}
      aria-label={t('Copy')}
      onClick={() => {
        void navigator.clipboard.writeText(text)
        setCopied(true)
        if (resetTimer.current) clearTimeout(resetTimer.current)
        resetTimer.current = setTimeout(() => {
          resetTimer.current = null
          setCopied(false)
        }, 1200)
      }}
      className={cn(
        'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground',
        className,
      )}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  )
}

const HIGHLIGHT_DEBOUNCE_MS = 120
const HIGHLIGHT_MAX_WAIT_MS = 240

export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [html, setHtml] = useState<string | null>(null)
  const theme = useSettings((s) => s.codeTheme)
  const bg = (CODE_THEMES[theme] ?? CODE_THEMES.github).bg
  const lastRunRef = useRef<{ at: number; lang?: string; theme?: Settings['codeTheme'] }>({ at: 0 })
  useEffect(() => {
    if (!lang) {
      setHtml(null)
      return
    }
    let live = true
    const run = () => {
      lastRunRef.current = { at: Date.now(), lang, theme }
      highlight(code, lang.toLowerCase(), theme)
        .then((out) => live && setHtml(out))
        .catch(() => {})
    }
    const prev = lastRunRef.current
    const immediate = prev.at === 0 || prev.lang !== lang || prev.theme !== theme
    if (immediate) {
      run()
      return () => {
        live = false
      }
    }
    const since = Date.now() - prev.at
    const delay = Math.max(0, Math.min(HIGHLIGHT_DEBOUNCE_MS, HIGHLIGHT_MAX_WAIT_MS - since))
    const timer = setTimeout(run, delay)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [code, lang, theme])
  // A block: a panel of its own, a copy
  // button at its corner under the pointer.
  return (
    <div
      className={cn(
        'group/code relative my-3 overflow-hidden rounded-xl border',
        !bg && 'bg-secondary/70',
        bg && 'code-themed',
      )}
      style={bg ? { background: bg } : undefined}
    >
      <CopyButton
        text={code}
        className="absolute top-2.5 right-2.5 z-10 bg-secondary opacity-0 group-hover/code:opacity-100"
      />
      {html ? (
        <div
          className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-(length:--code-size) leading-[1.6] [&_pre]:!bg-transparent"
          // Shiki's output: the code escaped, in spans.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-(length:--code-size) leading-[1.6]">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

/** Inside a link: a path in it is the link's words, not a chip. */
const InLink = createContext(false)

/** A file a reply names, as a chip a line high: its kind (a picture by itself) and name; a press shows it in the right panel, ⌘-press in its own app. */
export function FileChip({ path }: { path: string }) {
  const file = fileOf(path)
  const name = nameOf(file)
  const stat = useTimelineUi((s) => s.stats[file])
  const dir = file.endsWith('/') || !!stat?.dir
  const ext = extOf(name)
  const [light, dark] = colorOf(ext)
  return (
    <FileContextMenu path={file}>
      <button
        type="button"
        title={`${folderOf(file)}  ·  ${t('⌘-click to open in its app')}`}
        aria-label={t('Open')}
        onClick={(e) => (e.metaKey ? openPath(path) : showPathBeside(path))}
        className="mx-0.5 inline-flex h-5 max-w-[320px] items-center gap-[5px] rounded-md border bg-foreground/[0.04] pr-1.5 pl-[3px] align-baseline hover:bg-foreground/[0.08]"
      >
        {dir ? (
          <Folder className="size-[13px] shrink-0 text-muted-foreground" />
        ) : isPicture(ext) && !file.startsWith('~') ? (
          <img src={fileUrl(file)} alt="" className="size-3.5 shrink-0 rounded-[3px] object-cover" />
        ) : (
          <span
            className="flex h-[15px] shrink-0 items-center rounded-[3px] px-[3px] text-[9px] font-bold"
            style={{
              color: `light-dark(${light}, ${dark})`,
              background: `color-mix(in oklab, light-dark(${light}, ${dark}) 18%, transparent)`,
            }}
          >
            {ext ? ext.toUpperCase().slice(0, 4) : 'FILE'}
          </span>
        )}
        {/* The name sets the chip's baseline, so it sits on the sentence's line whatever the font (a middle alignment drifts with it). */}
        <span className="self-baseline truncate text-[14px] leading-[18px] font-medium text-foreground">{name}</span>
      </button>
    </FileContextMenu>
  )
}

function InlineCode({ children }: { children: React.ReactNode }) {
  const inLink = useContext(InLink)
  const text = String(children ?? '')
  const path = !inLink && isPath(text) ? fileOf(text) : null
  const exists = useTimelineUi((s) => (path ? s.stats[path]?.exists : undefined))
  useEffect(() => {
    if (path) statPaths([path])
  }, [path])
  if (path && exists) return <FileChip path={text} />
  return (
    <code className="rounded-[5px] border border-border/60 bg-muted/70 px-[5px] py-px font-mono text-[0.86em]">
      {children}
    </code>
  )
}

function childrenText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(childrenText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return childrenText(node.props.children)
  return ''
}

function useCachedPrMeta(repo: string, number: number): { state: string; draft: boolean; title: string } | null {
  const answer = useInbox((st) => st.data[viewKey(repo, number)])
  if (!answer?.ok) return null
  const v = answer.value
  return {
    state: typeof v.state === 'string' ? v.state : '',
    draft: v.draft === true,
    title: typeof v.title === 'string' ? v.title : '',
  }
}

function PrGlyph({ state, draft, className }: { state?: string; draft?: boolean; className?: string }) {
  switch ((state ?? '').toLowerCase()) {
    case 'merged':
      return <GitMerge className={cn('text-[#8250df] dark:text-[#a78bfa]', className)} />
    case 'closed':
      return <GitPullRequestClosed className={cn('text-destructive', className)} />
    case 'open':
      return draft ? (
        <GitPullRequestDraft className={cn('text-muted-foreground', className)} />
      ) : (
        <GitPullRequest className={cn('text-success', className)} />
      )
    default:
      return <GitPullRequest className={cn('text-muted-foreground', className)} />
  }
}

/** A GitHub PR link rendered as a compact inline chip (as `FileChip`); press opens PR detail, ⌘/Ctrl-press opens browser. */
export function PullRequestChip({
  pr,
  agentId,
  onBubble = false,
}: {
  pr: PullRequestRef
  agentId?: string
  onBubble?: boolean
}) {
  const meta = useCachedPrMeta(pr.repo, pr.number)
  const hint = t('⌘-click to open in browser')
  const tip = meta?.title
    ? `${pr.repo}#${pr.number} · ${meta.title}  ·  ${hint}`
    : `${pr.repo}#${pr.number}  ·  ${hint}`
  return (
    <a
      href={pr.url}
      title={tip}
      data-testid="pr-chip"
      onClick={(e) => {
        e.preventDefault()
        if (e.metaKey || e.ctrlKey) void window.aries.openExternal(pr.url)
        else openPullRequestInApp(pr, agentId ? { agentId } : undefined)
      }}
      className={cn(
        'mx-0.5 inline-flex h-5 max-w-[320px] items-center gap-[5px] rounded-md border px-1.5 align-baseline no-underline transition-colors',
        onBubble
          ? 'border-current/20 bg-current/[0.08] text-inherit hover:bg-current/[0.15]'
          : 'bg-foreground/[0.04] text-foreground hover:bg-foreground/[0.08]',
      )}
    >
      <PrGlyph
        state={meta?.state}
        draft={meta?.draft}
        className={cn('size-3 shrink-0', onBubble && !meta && 'text-current opacity-75')}
      />
      <span className="self-baseline truncate text-[13px] leading-[18px] font-medium">
        {shortPullRequestLabel(pr.repo, pr.number)}
      </span>
      {pr.tab === 'code' && (
        <span className={cn('shrink-0 text-[11px]', onBubble ? 'opacity-75' : 'text-muted-foreground')}>
          · {t('Code')}
        </span>
      )}
      {pr.tab === 'checks' && (
        <span className={cn('shrink-0 text-[11px]', onBubble ? 'opacity-75' : 'text-muted-foreground')}>
          · {t('Checks')}
        </span>
      )}
    </a>
  )
}

function PullRequestLink({ pr, children }: { pr: PullRequestRef; children: ReactNode }) {
  const meta = useCachedPrMeta(pr.repo, pr.number)
  const plain = childrenText(children)
  if (isBarePullRequestLink(plain, pr.url)) return <PullRequestChip pr={pr} />
  const hint = t('⌘-click to open in browser')
  const tip = meta?.title
    ? `${pr.repo}#${pr.number} · ${meta.title}  ·  ${hint}`
    : `${pr.repo}#${pr.number}  ·  ${hint}`
  return (
    <a
      href={pr.url}
      title={tip}
      data-testid="pr-link"
      onClick={(e) => {
        e.preventDefault()
        pressLink(pr.url, e.metaKey || e.ctrlKey)
      }}
      className="text-(--link) underline decoration-current/40 underline-offset-2 hover:decoration-current"
    >
      <PrGlyph
        state={meta?.state}
        draft={meta?.draft}
        className="mr-1 inline size-[13px] -translate-y-px align-middle"
      />
      <InLink.Provider value>{children}</InLink.Provider>
    </a>
  )
}

/** The folder a relative link in a reply is read from: the open conversation's, else its workspace's. */
function linkBase(): string | undefined {
  const { view, agents, workspaces } = useApp.getState()
  if (view.kind !== 'workspace') return undefined
  return (view.agentId && agents[view.agentId]?.cwd) || workspaces[view.workspaceId]?.directory || undefined
}

/** A link's address as written, but for unsafe schemes (react-markdown's own rule); a `file://` one kept, it opens here. */
const keepFileUrls = (url: string): string => (/^file:\/\//i.test(url) ? url : defaultUrlTransform(url))

/**
 * A press on a reply's link: a file's shows in the right panel as its chip
 * does (⌘: in its own app, a page in the default browser); a GitHub PR link opens in-app PR detail (⌘/Ctrl: default browser);
 * another web page's where links open (⌘: the default browser);
 * another (`mailto:`…) in its app. A heading's (`#…`) opens nothing.
 */
export function pressLink(href: string, cmd: boolean): void {
  const url = href.trim()
  const path = fileOfLink(url, linkBase())
  if (path) {
    if (cmd) openPath(path)
    else showPathBeside(path)
    return
  }
  const pr = parsePullRequestUrl(url)
  if (pr) {
    if (cmd) void window.aries.openExternal(url)
    else openPullRequestInApp(pr)
    return
  }
  if (/^https?:\/\//.test(url)) openWebLink(url, cmd)
  else if (!url.startsWith('#') && url.includes(':')) void window.aries.openExternal(url)
}

const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? '')
    const lang = /language-([\w+#.-]+)/.exec(className ?? '')?.[1]
    // A fenced block (it has a language, or runs over lines); else inline.
    if (lang || text.includes('\n')) return <CodeBlock code={text.replace(/\n$/, '')} lang={lang} />
    return <InlineCode>{children}</InlineCode>
  },
  a: ({ href, children }) => {
    const pr = href ? parsePullRequestUrl(href) : null
    if (pr) return <PullRequestLink pr={pr}>{children}</PullRequestLink>
    const path = href ? fileOfLink(href.trim(), linkBase()) : null
    const link = (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault()
          pressLink(href ?? '', e.metaKey || e.ctrlKey)
        }}
        className="text-(--link) underline decoration-current/40 underline-offset-2 hover:decoration-current"
      >
        <InLink.Provider value>{children}</InLink.Provider>
      </a>
    )
    return path ? <FileContextMenu path={fileOf(path)}>{link}</FileContextMenu> : link
  },
  table: ({ children }) => (
    <div className="scroll-thin my-3 overflow-x-auto rounded-lg border">
      <table className="md-table w-full border-collapse text-[13px]">{children}</table>
    </div>
  ),
  // Lines between the columns as well as the rows, none on the outer edge (the frame's).
  th: ({ children }) => (
    <th className="border-r border-b bg-muted/50 px-3 py-1.5 text-left font-medium last:border-r-0">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-r border-b px-3 py-1.5 align-top last:border-r-0 [tr:last-child>&]:border-b-0">{children}</td>
  ),
}

/** An assistant's text, as Markdown. Memoized: a streaming row re-renders only itself. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={cn(
        'selectable text-(length:--message-size) leading-(--message-leading) break-words',
        '[&_p]:my-[calc(var(--spacing)*3*var(--para))] [&_ul]:my-[calc(var(--spacing)*3*var(--para))] [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-[calc(var(--spacing)*3*var(--para))] [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
        '[&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-[19px] [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[17px] [&_h2]:font-semibold',
        '[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-[15px] [&_h3]:font-semibold [&_strong]:font-semibold',
        '[&_blockquote]:my-3 [&_blockquote]:border-l-[3px] [&_blockquote]:border-border [&_blockquote]:pl-3.5 [&_blockquote]:text-foreground/85',
        '[&_hr]:my-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkNormalizePullRequestAutolinks]}
        components={components}
        urlTransform={keepFileUrls}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
