import { cjk } from '@streamdown/cjk'
import { Check, Copy, Folder, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react'
import {
  cloneElement,
  createContext,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { type Components, defaultRemarkPlugins, Streamdown, useIsCodeFenceIncomplete } from 'streamdown/core'
import {
  isBarePullRequestLink,
  parsePullRequestUrl,
  type PullRequestRef,
  shortPullRequestLabel,
} from '@aries/core/github'
import { colorOf, extOf, fileOf, fileOfLink, fileUrl, folderOf, isPath, isPicture, nameOf } from '@aries/core/text'
import { t } from '@/i18n'
import { CODE_THEMES, highlightCodeHtml, highlightCodeHtmlSync } from '@/lib/shiki'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { openPullRequestInApp, useInbox, viewKey } from '../github/store'
import { FileContextMenu } from './Cards'
import { remarkNormalizePullRequestAutolinks } from './markdownLinks'
import { openPath, openWebLink, showPathBeside, statPaths, useTimelineUi } from './store'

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
      data-find-skip=""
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

const STREAM_HIGHLIGHT_MS = 80
const STREAM_HIGHLIGHT_MAX_CHARS = 24_000

export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const theme = useSettings((s) => s.codeTheme)
  const incomplete = useIsCodeFenceIncomplete()
  const normalizedLang = lang?.toLowerCase()
  const syncHtml = !incomplete && normalizedLang ? highlightCodeHtmlSync(code, normalizedLang, theme, true) : null
  const [highlighted, setHighlighted] = useState<string | null>(syncHtml)
  const lastStreamAt = useRef(0)
  const pair = CODE_THEMES[theme] ?? CODE_THEMES.github
  useEffect(() => {
    if (!normalizedLang) {
      setHighlighted(null)
      return
    }
    if (incomplete) {
      if (code.length > STREAM_HIGHLIGHT_MAX_CHARS) {
        setHighlighted(null)
        return
      }
      let live = true
      const elapsed = Date.now() - lastStreamAt.current
      const runHighlight = () => {
        lastStreamAt.current = Date.now()
        const sync = highlightCodeHtmlSync(code, normalizedLang, theme, false)
        if (sync !== null) {
          if (live) setHighlighted(sync)
          return
        }
        highlightCodeHtml(code, normalizedLang, theme, false)
          .then((out) => live && out !== null && setHighlighted(out))
          .catch(() => {})
      }
      if (elapsed >= STREAM_HIGHLIGHT_MS) {
        runHighlight()
        return () => {
          live = false
        }
      }
      const timer = setTimeout(runHighlight, STREAM_HIGHLIGHT_MS - elapsed)
      return () => {
        live = false
        clearTimeout(timer)
      }
    }
    const hit = highlightCodeHtmlSync(code, normalizedLang, theme, true)
    if (hit !== null) {
      setHighlighted(hit)
      return
    }
    let live = true
    highlightCodeHtml(code, normalizedLang, theme, true)
      .then((out) => live && setHighlighted(out))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [code, normalizedLang, theme, incomplete])
  const html = syncHtml ?? highlighted
  return (
    <div
      className={cn('group/code relative my-3 overflow-hidden rounded-xl border', !pair.bg && 'bg-secondary/70')}
      style={pair.bg ? { background: pair.bg, color: pair.fg ?? undefined } : undefined}
    >
      <CopyButton
        text={code}
        className="absolute top-2.5 right-2.5 z-10 bg-secondary opacity-0 group-hover/code:opacity-100"
      />
      {html ? (
        <div
          className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-(length:--code-size) leading-[1.6] [&_pre]:!bg-transparent"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-(length:--code-size) leading-[1.6]">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
})

const InLink = createContext(false)

export const FileChip = memo(function FileChip({ path }: { path: string }) {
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
        <span className="self-baseline truncate text-[14px] leading-[18px] font-medium text-foreground">{name}</span>
      </button>
    </FileContextMenu>
  )
})

const INLINE_CODE_CLASS = 'rounded-[5px] border border-border/60 bg-muted/70 px-[5px] py-px font-mono text-[0.86em]'

const PathInlineCode = memo(function PathInlineCode({ path, text }: { path: string; text: string }) {
  const exists = useTimelineUi((s) => s.stats[path]?.exists)
  useEffect(() => {
    statPaths([path])
  }, [path])
  if (exists) return <FileChip path={text} />
  return <code className={INLINE_CODE_CLASS}>{text}</code>
})

const InlineCode = memo(function InlineCode({ children }: { children: ReactNode }) {
  const inLink = useContext(InLink)
  const text = String(children ?? '')
  const path = !inLink && isPath(text) ? fileOf(text) : null
  if (path) return <PathInlineCode path={path} text={text} />
  return <code className={INLINE_CODE_CLASS}>{children}</code>
})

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

export const PullRequestChip = memo(function PullRequestChip({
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
})

const PullRequestLink = memo(function PullRequestLink({ pr, children }: { pr: PullRequestRef; children: ReactNode }) {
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
})

function linkBase(): string | undefined {
  const { view, agents, workspaces } = useApp.getState()
  if (view.kind !== 'workspace') return undefined
  return (view.agentId && agents[view.agentId]?.cwd) || workspaces[view.workspaceId]?.directory || undefined
}

const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp|file|aries-file):/i
const INCOMPLETE_LINK = 'streamdown:incomplete-link'

function keepFileUrls(url: string): string {
  if (url === INCOMPLETE_LINK) return url
  const colon = url.indexOf(':')
  if (colon === -1) return url
  const question = url.indexOf('?')
  const hash = url.indexOf('#')
  const slash = url.indexOf('/')
  if ((slash !== -1 && colon > slash) || (question !== -1 && colon > question) || (hash !== -1 && colon > hash)) {
    return url
  }
  return SAFE_PROTOCOL.test(url) ? url : ''
}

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

const PLUGINS = { cjk }
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), remarkNormalizePullRequestAutolinks]
const REHYPE_PLUGINS: never[] = []
const LINK_SAFETY = { enabled: false } as const

const components: Components = {
  p: 'p',
  h1: 'h1',
  h2: 'h2',
  h3: 'h3',
  h4: 'h4',
  h5: 'h5',
  h6: 'h6',
  ul: 'ul',
  ol: 'ol',
  li: 'li',
  hr: 'hr',
  strong: 'strong',
  blockquote: 'blockquote',
  thead: 'thead',
  tbody: 'tbody',
  tr: 'tr',
  sup: 'sup',
  sub: 'sub',
  img: 'img',
  pre: ({ children }) =>
    isValidElement(children) ? (
      cloneElement(children as ReactElement<{ 'data-block'?: string }>, { 'data-block': 'true' })
    ) : (
      <>{children}</>
    ),
  code: ({ className, children, ...rest }) => {
    const text = String(children ?? '')
    const lang = /language-([\w+#.-]+)/.exec(className ?? '')?.[1]
    if ('data-block' in rest || lang || text.includes('\n')) {
      return <CodeBlock code={text.replace(/\n$/, '')} lang={lang} />
    }
    return <InlineCode>{children}</InlineCode>
  },
  a: ({ href, children }) => {
    if (href === INCOMPLETE_LINK) {
      return <span className="text-(--link) underline decoration-current/40 underline-offset-2">{children}</span>
    }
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
  th: ({ children }) => (
    <th className="border-r border-b bg-muted/50 px-3 py-1.5 text-left font-medium last:border-r-0">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-r border-b px-3 py-1.5 align-top last:border-r-0 [tr:last-child>&]:border-b-0">{children}</td>
  ),
}

export const Markdown = memo(function Markdown({
  text,
  className,
  streaming = false,
}: {
  text: string
  className?: string
  streaming?: boolean
}) {
  const streamed = useRef(streaming)
  if (streaming) streamed.current = true
  return (
    <Streamdown
      mode={streamed.current ? 'streaming' : 'static'}
      isAnimating={streaming}
      parseIncompleteMarkdown={streaming}
      controls={false}
      linkSafety={LINK_SAFETY}
      plugins={PLUGINS}
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      urlTransform={keepFileUrls}
      components={components}
      className={cn(
        'space-y-0 selectable text-(length:--message-size) leading-(--message-leading) break-words',
        '[&_p]:my-[calc(var(--spacing)*3*var(--para))] [&_ul]:my-[calc(var(--spacing)*3*var(--para))] [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-[calc(var(--spacing)*3*var(--para))] [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
        '[&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-[19px] [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[17px] [&_h2]:font-semibold',
        '[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-[15px] [&_h3]:font-semibold [&_strong]:font-semibold',
        '[&_blockquote]:my-3 [&_blockquote]:border-l-[3px] [&_blockquote]:border-border [&_blockquote]:pl-3.5 [&_blockquote]:text-foreground/85',
        '[&_hr]:my-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        className,
      )}
    >
      {text}
    </Streamdown>
  )
})
