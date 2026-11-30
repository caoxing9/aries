import {
  Bot,
  ChevronRight,
  CircleAlert,
  FilePen,
  FilePlus,
  FileText,
  Globe,
  LoaderCircle,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import { memo, useState } from 'react'
import type { Item } from '@/lib/timeline'
import { cn, tildify } from '@/lib/utils'
import { openPathFromConversation } from '@/features/terminal/files'
import { CodeBlock } from './Markdown'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

const str = (v: Json, k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined)

const icons: Record<string, typeof Wrench> = {
  shell: SquareTerminal,
  read: FileText,
  edit: FilePen,
  write: FilePlus,
  search: Search,
  fetch: Globe,
  sub_agent: Bot,
}

function verb(tool: Tool): string {
  const done = tool.status === 'completed'
  switch (tool.detailType) {
    case 'shell':
      return done ? 'Ran' : 'Running'
    case 'read':
      return done ? 'Read' : 'Reading'
    case 'edit':
      return done ? 'Edited' : 'Editing'
    case 'write':
      return done ? 'Wrote' : 'Writing'
    case 'search':
      return done ? 'Searched' : 'Searching'
    case 'fetch':
      return done ? 'Fetched' : 'Fetching'
    case 'sub_agent':
      return 'Agent'
    default:
      return tool.name || 'Tool'
  }
}

/** The file's name, and its folder after it. */
function pathParts(path: string): [string, string] {
  const i = path.lastIndexOf('/')
  return i < 0 ? [path, ''] : [path.slice(i + 1), tildify(path.slice(0, i))]
}

/** What an edit changed, as a unified diff, when the detail carries one. */
function diffOf(detail: Json): string | null {
  const unified = str(detail, 'unifiedDiff')
  if (unified) return unified
  const oldString = str(detail, 'oldString')
  const newString = str(detail, 'newString')
  if (oldString === undefined && newString === undefined) return null
  const lines = (s: string | undefined, sign: string) => (s ? s.split('\n').map((l) => `${sign}${l}`) : [])
  return [...lines(oldString, '-'), ...lines(newString, '+')].join('\n')
}

function Body({ tool }: { tool: Tool }) {
  const d = tool.detail
  const output = str(d, 'output')
  if (tool.detailType === 'shell') {
    const command = str(d, 'command') ?? ''
    // The row says a short command whole; a long one is shown in full here.
    const long = command.includes('\n') || command.length > 72
    return (
      <div className="flex flex-col gap-2">
        {long && <CodeBlock code={command} lang="bash" />}
        {output && <pre className="scroll-thin max-h-80 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">{output}</pre>}
      </div>
    )
  }
  if (tool.detailType === 'edit' || tool.detailType === 'write') {
    const diff = tool.detailType === 'edit' ? diffOf(d) : null
    const content = str(d, 'content')
    if (diff) return <CodeBlock code={diff} lang="diff" />
    if (content) return <CodeBlock code={content} lang={str(d, 'filePath')?.split('.').pop()} />
  }
  if (output) {
    return <pre className="scroll-thin max-h-80 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">{output}</pre>
  }
  const rest = Object.fromEntries(Object.entries(d).filter(([k, v]) => k !== 'type' && v !== null && v !== ''))
  if (Object.keys(rest).length === 0) return null
  return <CodeBlock code={JSON.stringify(rest, null, 2)} lang="json" />
}

/** A tool call: one line (what, on what, how it went) that opens to its detail. */
export const ToolRow = memo(function ToolRow({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false)
  const Icon = icons[tool.detailType] ?? Wrench
  const running = tool.status === 'running' || tool.status === 'pending' || tool.status === ''
  const failed = tool.status === 'failed' || !!tool.error
  const isPath = ['read', 'edit', 'write'].includes(tool.detailType)
  const [name, dir] = isPath ? pathParts(tool.summary) : [tool.summary, '']
  return (
    <div className="my-0.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="group flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
      >
        {running ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Icon className="size-3.5 shrink-0" />
        )}
        <span className={cn('shrink-0 font-medium', running && 'shimmer-text')}>{verb(tool)}</span>
        <span className={cn('min-w-0 truncate', tool.detailType === 'shell' && 'font-mono text-[12px]')}>
          {isPath && tool.summary ? (
            // The file opens in the Files panel; the rest of the row still opens the detail.
            <span
              role="link"
              title={`Open ${tool.summary}`}
              className="text-foreground/80 underline-offset-2 hover:text-foreground hover:underline"
              onClick={(e) => {
                e.stopPropagation()
                openPathFromConversation(tool.summary)
              }}
            >
              {name}
            </span>
          ) : (
            <span className="text-foreground/80">{name}</span>
          )}
          {dir && <span className="ml-1.5 text-muted-foreground/70">{dir}</span>}
        </span>
        <ChevronRight className={cn('ml-auto size-3.5 shrink-0 opacity-0 transition group-hover:opacity-60', open && 'rotate-90 opacity-60')} />
      </button>
      {open && (
        <div className="selectable mt-1 mb-2 ml-6">
          {tool.error && <p className="mb-2 text-[12.5px] text-destructive">{tool.error}</p>}
          <Body tool={tool} />
        </div>
      )}
    </div>
  )
})
