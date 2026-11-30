import { Check, Copy } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BundledLanguage, HighlighterGeneric, BundledTheme } from 'shiki'
import { cn } from '@/lib/utils'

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
      title="Copy"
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
  return (
    <div className="group/code relative my-3 overflow-hidden rounded-lg border bg-card">
      <div className="flex h-8 items-center justify-between border-b bg-muted/40 pr-1 pl-3 text-[11.5px] text-muted-foreground">
        <span className="font-mono">{lang || 'text'}</span>
        <CopyButton text={code} />
      </div>
      {html ? (
        <div
          className="scroll-thin overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.6] [&_pre]:!bg-transparent"
          // Shiki's output: the code escaped, in spans.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="scroll-thin overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.6]">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? '')
    const lang = /language-([\w+#.-]+)/.exec(className ?? '')?.[1]
    // A fenced block (it has a language, or runs over lines); else inline.
    if (lang || text.includes('\n')) return <CodeBlock code={text.replace(/\n$/, '')} lang={lang} />
    return (
      <code className="rounded-[5px] border border-border/60 bg-muted/70 px-[5px] py-px font-mono text-[0.86em]">{children}</code>
    )
  },
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault()
        if (href) void window.sophon.openExternal(href)
      }}
      className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
    >
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="scroll-thin my-3 overflow-x-auto rounded-lg border">
      <table className="w-full border-collapse text-[13px]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b bg-muted/50 px-3 py-1.5 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border-b border-border/60 px-3 py-1.5 align-top">{children}</td>,
}

/** An assistant's text, as Markdown. Memoized: a streaming row re-renders only itself. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={cn(
        'selectable text-[14.5px] leading-[1.7] break-words',
        '[&_p]:my-2.5 [&_ul]:my-2.5 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-2.5 [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
        '[&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-[19px] [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[17px] [&_h2]:font-semibold',
        '[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-[15px] [&_h3]:font-semibold [&_strong]:font-semibold',
        '[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground',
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
