import { Check, Copy, Folder } from 'lucide-react'
import { createContext, memo, useContext, useEffect, useState } from 'react'
import { t } from '@/i18n'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BundledLanguage, HighlighterGeneric, BundledTheme } from 'shiki'
import { cn } from '@/lib/utils'
import { openPath, openWebLink, previewPath, statPaths, useTimelineUi } from './store'
import { colorOf, extOf, fileOf, fileOfLink, fileUrl, folderOf, isPath, isPicture, nameOf } from '@aries/core/text'

// One highlighter for the app, loaded on first use; a language is loaded
// the first time a block in it is shown.
let highlighter: Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> | null = null
const loaded = new Set<string>()

async function highlight(code: string, lang: string): Promise<string | null> {
  const shiki = await import('shiki')
  highlighter ??= shiki.createHighlighter({ themes: ['github-light-default', 'github-dark-default'], langs: [] })
  const h = await highlighter
  const id = (shiki.bundledLanguagesAlias as Record<string, unknown>)[lang] ? lang : lang in shiki.bundledLanguages ? lang : null
  if (!id) return null
  if (!loaded.has(id)) {
    await h.loadLanguage(id as BundledLanguage)
    loaded.add(id)
  }
  return h.codeToHtml(code, {
    lang: id,
    themes: { light: 'github-light-default', dark: 'github-dark-default' },
    defaultColor: 'light',
  })
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      title={t('Copy')}
      aria-label={t('Copy')}
      onClick={() => {
        void navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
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

export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    if (lang) {
      highlight(code, lang.toLowerCase())
        .then((out) => live && setHtml(out))
        .catch(() => {})
    }
    return () => {
      live = false
    }
  }, [code, lang])
  // A block: a panel of its own, a copy
  // button at its corner under the pointer.
  return (
    <div className="group/code relative my-3 overflow-hidden rounded-xl border bg-secondary/70">
      <CopyButton text={code} className="absolute top-2.5 right-2.5 z-10 bg-secondary opacity-0 group-hover/code:opacity-100" />
      {html ? (
        <div
          className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-[13px] leading-[1.6] [&_pre]:!bg-transparent"
          // Shiki's output: the code escaped, in spans.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="scroll-thin overflow-x-auto px-4 py-3 font-mono text-[13px] leading-[1.6]">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

/** Inside a link: a path in it is the link's words, not a chip. */
const InLink = createContext(false)

/** A file a reply names, as a chip a line high: its kind (a picture by itself) and name; a press shows it here, large, ⌘-press in the Finder. */
export function FileChip({ path }: { path: string }) {
  const file = fileOf(path)
  const name = nameOf(file)
  const stat = useTimelineUi((s) => s.stats[file])
  const dir = file.endsWith('/') || !!stat?.dir
  const ext = extOf(name)
  const [light, dark] = colorOf(ext)
  return (
    <button
      type="button"
      title={`${folderOf(file)}  ·  ${t('⌘-click to show in Finder')}`}
      aria-label={t('Open')}
      onClick={(e) => (e.metaKey ? openPath(path, true) : previewPath(path))}
      className="mx-0.5 inline-flex h-5 max-w-[320px] items-center gap-[5px] rounded-md border bg-foreground/[0.04] pr-1.5 pl-[3px] align-baseline hover:bg-foreground/[0.08]"
    >
      {dir ? (
        <Folder className="size-[13px] shrink-0 text-muted-foreground" />
      ) : isPicture(ext) && !file.startsWith('~') ? (
        <img src={fileUrl(file)} alt="" className="size-3.5 shrink-0 rounded-[3px] object-cover" />
      ) : (
        <span
          className="flex h-[15px] shrink-0 items-center rounded-[3px] px-[3px] text-[9px] font-bold"
          style={{ color: `light-dark(${light}, ${dark})`, background: `color-mix(in oklab, light-dark(${light}, ${dark}) 18%, transparent)` }}
        >
          {ext ? ext.toUpperCase().slice(0, 4) : 'FILE'}
        </span>
      )}
      {/* The name sets the chip's baseline, so it sits on the sentence's line whatever the font (a middle alignment drifts with it). */}
      <span className="self-baseline truncate text-[14px] leading-[18px] font-medium text-foreground">{name}</span>
    </button>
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
  return <code className="rounded-[5px] border border-border/60 bg-muted/70 px-[5px] py-px font-mono text-[0.86em]">{children}</code>
}

/**
 * A press on a reply's link: a file's shows here as its chip does (⌘: in
 * the Finder); a web page's where links open (⌘: the default browser);
 * another (`mailto:`…) in its app. A heading's (`#…`) opens nothing.
 */
export function pressLink(href: string, cmd: boolean): void {
  const url = href.trim()
  const path = fileOfLink(url)
  if (path) {
    if (cmd) openPath(path, true)
    else previewPath(path)
  }
  else if (/^https?:\/\//.test(url)) openWebLink(url, cmd)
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
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault()
        pressLink(href ?? '', e.metaKey)
      }}
      className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
    >
      <InLink.Provider value>{children}</InLink.Provider>
    </a>
  ),
  table: ({ children }) => (
    <div className="scroll-thin my-3 overflow-x-auto rounded-lg border">
      <table className="md-table w-full border-collapse text-[13px]">{children}</table>
    </div>
  ),
  // Lines between the columns as well as the rows, none on the outer edge (the frame's).
  th: ({ children }) => <th className="border-r border-b bg-muted/50 px-3 py-1.5 text-left font-medium last:border-r-0">{children}</th>,
  td: ({ children }) => (
    <td className="border-r border-b px-3 py-1.5 align-top last:border-r-0 [tr:last-child>&]:border-b-0">{children}</td>
  ),
}

/** An assistant's text, as Markdown. Memoized: a streaming row re-renders only itself. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={cn(
        'selectable text-[15px] leading-6 break-words',
        '[&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
        '[&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-[19px] [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[17px] [&_h2]:font-semibold',
        '[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-[15px] [&_h3]:font-semibold [&_strong]:font-semibold',
        '[&_blockquote]:my-3 [&_blockquote]:border-l-[3px] [&_blockquote]:border-border [&_blockquote]:pl-3.5 [&_blockquote]:text-foreground/85',
        '[&_hr]:my-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        className,
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
