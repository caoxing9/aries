import {
  ArrowUpRight,
  Bot,
  ChevronRight,
  ClipboardList,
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
import { memo, useContext, useState } from 'react'
import type { Item } from '@/lib/timeline'
import { cn, tildify } from '@/lib/utils'
import { openPathFromConversation } from '@/features/terminal/files'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { openSubagent, useConversation } from '../conversation/store'
import { CodeBlock, Markdown } from './Markdown'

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
  plan: ClipboardList,
}

const SEARCHES: Record<string, string> = { grep: 'Grep', glob: 'Glob', web_search: 'Web search' }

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
    case 'plan':
      return 'Plan'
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

const Output = ({ text }: { text: string }) => (
  <pre className="scroll-thin max-h-80 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">
    {text}
  </pre>
)

/** A sub-agent's call: what it was asked, and its conversation a press away. */
function SubAgentBody({ tool }: { tool: Tool }) {
  const ctx = useContext(TimelineActionsContext)
  const d = tool.detail
  const known = useConversation((s) => (ctx ? s.subagents[ctx.agentId]?.some((x) => x.id === tool.callId) : false))
  const kind = str(d, 'subAgentType')
  const log = str(d, 'log')
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card px-3 py-2.5">
      <div className="flex items-center gap-2 text-[12.5px]">
        {kind && <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11.5px] text-muted-foreground">{kind}</span>}
        <span className="min-w-0 flex-1 truncate text-foreground/85">{str(d, 'description') ?? ''}</span>
        {ctx && !ctx.readOnly && known && (
          <button
            type="button"
            onClick={() => openSubagent(ctx.agentId, tool.callId)}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] text-primary hover:bg-primary/10"
          >
            Open conversation
            <ArrowUpRight className="size-3.5" />
          </button>
        )}
      </div>
      {log && <Output text={log} />}
    </div>
  )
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
        {output && <Output text={output} />}
      </div>
    )
  }
  if (tool.detailType === 'edit' || tool.detailType === 'write') {
    const diff = tool.detailType === 'edit' ? diffOf(d) : null
    const content = str(d, 'content')
    if (diff) return <CodeBlock code={diff} lang="diff" />
    if (content) return <CodeBlock code={content} lang={str(d, 'filePath')?.split('.').pop()} />
  }
  if (tool.detailType === 'read') {
    const content = str(d, 'content')
    if (content) return <CodeBlock code={content} lang={str(d, 'filePath')?.split('.').pop()} />
  }
  if (tool.detailType === 'sub_agent') return <SubAgentBody tool={tool} />
  if (tool.detailType === 'search') {
    const files = Array.isArray(d.filePaths) ? d.filePaths.filter((f): f is string => typeof f === 'string') : []
    const content = str(d, 'content')
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <span className="rounded-md bg-muted px-1.5 py-0.5">{SEARCHES[str(d, 'toolName') ?? ''] ?? 'Search'}</span>
          <span className="font-mono text-foreground/80">{str(d, 'query')}</span>
        </div>
        {files.length > 0 ? (
          <div className="scroll-thin max-h-64 overflow-auto rounded-lg border bg-card py-1">
            {files.map((f) => (
              <div key={f} className="flex h-6 items-center gap-2 px-2.5 font-mono text-[12px]">
                <FileText className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">{tildify(f)}</span>
              </div>
            ))}
          </div>
        ) : (
          content && <Output text={content} />
        )}
      </div>
    )
  }
  if (tool.detailType === 'fetch') {
    const url = str(d, 'url')
    const result = str(d, 'result')
    return (
      <div className="flex flex-col gap-2">
        {url && (
          <a
            href={url}
            onClick={(e) => {
              e.preventDefault()
              void window.sophon.openExternal(url)
            }}
            className="flex items-center gap-1 truncate text-[12.5px] text-primary underline decoration-primary/40 underline-offset-2"
          >
            {url}
            <ArrowUpRight className="size-3.5 shrink-0" />
          </a>
        )}
        {str(d, 'prompt') && <p className="text-[12.5px] text-muted-foreground">{str(d, 'prompt')}</p>}
        {result && (
          <div className="scroll-thin max-h-80 overflow-auto rounded-lg border bg-card px-3 py-2">
            <Markdown text={result} className="text-[13px]" />
          </div>
        )}
      </div>
    )
  }
  if (output) return <Output text={output} />
  const rest = Object.fromEntries(Object.entries(d).filter(([k, v]) => k !== 'type' && v !== null && v !== ''))
  if (Object.keys(rest).length === 0) return null
  return <CodeBlock code={JSON.stringify(rest, null, 2)} lang="json" />
}

/** A plan the agent wrote (Claude Code's ExitPlanMode): shown whole, as a card. */
function PlanRow({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(true)
  const text = str(tool.detail, 'text') ?? ''
  return (
    <div className="my-3 overflow-hidden rounded-xl border bg-card">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex h-9 w-full items-center gap-2 border-b bg-muted/40 px-3 text-left text-[13px] font-medium hover:bg-muted/70"
      >
        <ClipboardList className="size-4 text-primary" />
        Plan
        <ChevronRight className={cn('ml-auto size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="scroll-thin max-h-[420px] overflow-y-auto px-4 py-3">
          <Markdown text={text} />
        </div>
      )}
    </div>
  )
}

/** A tool call: one line (what, on what, how it went) that opens to its detail. */
export const ToolRow = memo(function ToolRow({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false)
  if (tool.detailType === 'plan' && str(tool.detail, 'text')) return <PlanRow tool={tool} />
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
