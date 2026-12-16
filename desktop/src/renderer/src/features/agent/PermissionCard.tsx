import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleDot,
  ExternalLink,
  FileText,
  Globe,
  ListTodo,
  Pencil,
  Search,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { diffEntriesOf } from '@aries/core/diff'
import { AUTO_RESOLVE_SHOWN_MS, autoResolveSecondsLeft, type Permission, questionsOf } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { answerPermission, snoozePermission } from '@/store/app'
import { Mark } from '../composer/marks'
import { Markdown } from '../timeline/Markdown'

export interface PermissionSource {
  label: string
  provider: string
  model?: string
}

const BIG = 'h-[34px] px-3.5 text-[14px]'

/** A card over the composer: its glyph and title, then what it asks; with `onToggle`, the title folds it down to that one row. */
function Card({
  icon,
  title,
  warning,
  source,
  collapsed,
  onToggle,
  children,
}: {
  icon: React.ReactNode
  title: string
  warning?: boolean
  source?: PermissionSource
  collapsed?: boolean
  onToggle?: () => void
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'mb-2 flex flex-col gap-3 overflow-hidden rounded-xl border bg-card p-4 shadow-sm',
        warning && 'border-(--dot-warn)/50',
      )}
      data-testid="permission-card"
    >
      {source && (
        <div className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <Mark provider={source.provider} size={13} />
          <span className="truncate font-medium text-foreground">{tf('From worker: {}', source.label)}</span>
          {source.model && <span className="truncate font-mono text-[11px] opacity-80">{source.model}</span>}
        </div>
      )}
      <div className="flex items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
        {icon}
        <span className="flex-1 text-[14px] font-medium">{title}</span>
        {onToggle && (
          <Button
            variant="ghost"
            size="icon"
            className="-my-1 -mr-1.5 size-7 text-muted-foreground"
            aria-label={collapsed ? t('Expand') : t('Collapse')}
            aria-expanded={!collapsed}
            title={collapsed ? t('Expand') : t('Collapse')}
            data-testid="permission-card-toggle"
            onClick={onToggle}
          >
            {collapsed ? <ChevronUp /> : <ChevronDown />}
          </Button>
        )}
      </div>
      {!collapsed && children}
    </div>
  )
}

/** The host's answers to it, in the language shown: the first that allows is the primary one. */
function Actions({ agentId, permission }: { agentId: string; permission: Permission }) {
  if (!permission.actions.length)
    return (
      <div className="flex flex-wrap gap-2">
        <Button className={BIG} onClick={() => answerPermission(agentId, permission.id, true)}>
          <Check />
          {t('Allow')}
        </Button>
        <Button variant="secondary" className={BIG} onClick={() => answerPermission(agentId, permission.id, false)}>
          {t('Deny')}
        </Button>
      </div>
    )
  const primary = permission.actions.findIndex((a) => a.allow)
  return (
    <div className="flex flex-wrap gap-2">
      {permission.actions.map((action, i) => (
        <Button
          key={`${action.id}-${i}`}
          variant={i === primary ? 'default' : 'secondary'}
          className={BIG}
          onClick={() => answerPermission(agentId, permission.id, action.allow, { actionId: action.id || undefined })}
        >
          {action.label ? t(action.label) : action.id}
        </Button>
      ))}
    </div>
  )
}

/** One answer to a question, a row as wide as the card: its label and description; a round mark for one of several, a square for any. */
function Option({
  label,
  detail,
  multi,
  on,
  onClick,
}: {
  label: string
  detail: string
  multi: boolean
  on: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        'flex items-start gap-3 rounded-lg border px-3 py-2.5 text-left hover:bg-(--hl)',
        on ? 'border-primary/60 bg-primary/8' : 'border-border',
      )}
    >
      <span
        className={cn(
          'mt-0.5 flex size-4 shrink-0 items-center justify-center border',
          multi ? 'rounded-[4px]' : 'rounded-full',
          on ? 'border-primary bg-primary' : 'border-(--border-strong)',
        )}
      >
        {on &&
          (multi ? (
            <Check className="size-[11px] text-primary-foreground" strokeWidth={3} />
          ) : (
            <span className="size-1.5 rounded-full bg-primary-foreground" />
          ))}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[14px] leading-5 font-medium text-foreground">{label}</span>
        {detail && <span className="text-[12px] leading-[19px] text-muted-foreground">{detail}</span>}
      </span>
    </button>
  )
}

/** Seconds left before a question goes on without an answer, in its last minute; sleeps until the final 60s window and stops at 0. */
function useAutoResolveLeft(permission: Permission): number | undefined {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const at = permission.autoResolveAt
    if (at === undefined) return
    let waitTimer: ReturnType<typeof setTimeout> | null = null
    let tickTimer: ReturnType<typeof setInterval> | null = null
    const startTicking = () => {
      const current = Date.now()
      setNow(current)
      if (current >= at) return
      tickTimer = setInterval(() => {
        const tNow = Date.now()
        setNow(tNow)
        if (tNow >= at && tickTimer) {
          clearInterval(tickTimer)
          tickTimer = null
        }
      }, 1000)
    }
    const remaining = at - Date.now()
    if (remaining <= 0) {
      setNow(Date.now())
      return
    }
    if (remaining > AUTO_RESOLVE_SHOWN_MS) {
      waitTimer = setTimeout(() => {
        waitTimer = null
        startTicking()
      }, remaining - AUTO_RESOLVE_SHOWN_MS)
    } else {
      startTicking()
    }
    return () => {
      if (waitTimer) clearTimeout(waitTimer)
      if (tickTimer) clearInterval(tickTimer)
    }
  }, [permission.autoResolveAt])
  return autoResolveSecondsLeft(permission, now)
}

/** Isolated countdown readout so ticking once per second doesn't re-render the full Questions form. */
function AutoResolveCountdown({ permission }: { permission: Permission }) {
  const left = useAutoResolveLeft(permission)
  if (left === undefined) return null
  return (
    <span
      className="ml-auto self-center text-[12.5px] text-muted-foreground tabular-nums"
      data-testid="question-countdown"
    >
      {tf('Continues without an answer in {}s', left)}
    </span>
  )
}

/** A form for an agent's questions: options as choices (one or several), an "Other" answer, and Submit / Dismiss. */
function Questions({
  agentId,
  permission,
  source,
}: {
  agentId: string
  permission: Permission
  source?: PermissionSource
}) {
  const questions = questionsOf(permission.input) ?? []
  const [chosen, setChosen] = useState<string[][]>(() =>
    questions.map((q) => {
      if (!q.options.length || q.defaultValue === undefined) return []
      const labels = new Set(q.options.map((o) => o.label))
      const raw = Array.isArray(q.defaultValue) ? q.defaultValue : [q.defaultValue]
      return raw.filter((v) => labels.has(v))
    }),
  )
  const [other, setOther] = useState<string[]>(() =>
    questions.map((q) => {
      if (q.defaultValue === undefined || Array.isArray(q.defaultValue)) return ''
      if (q.options.some((o) => o.label === q.defaultValue)) return ''
      return q.defaultValue
    }),
  )
  const answered = questions.every((q, i) => q.required === false || chosen[i].length > 0 || other[i].trim())
  // Folded away to read the conversation behind it; still waiting, and what's picked so far stays.
  const [collapsed, setCollapsed] = useState(false)
  // One the agent can go on without counts down in its last minute; starting on an answer stops that.
  const touch = () => snoozePermission(agentId, permission.id)

  const pick = (q: number, label: string, multi: boolean) => {
    touch()
    setChosen((c) =>
      c.map((list, i) =>
        i !== q ? list : multi ? (list.includes(label) ? list.filter((l) => l !== label) : [...list, label]) : [label],
      ),
    )
    if (!multi) setOther((o) => o.map((v, i) => (i === q ? '' : v)))
  }

  const submit = () => {
    const answers: Record<string, string> = {}
    const values: Record<string, string | string[]> = {}
    questions.forEach((q, i) => {
      const typed = other[i].trim()
      const key = q.id ?? q.header
      if (q.multi) {
        const picked = typed ? [...chosen[i], typed] : chosen[i]
        answers[q.header] = picked.join(', ')
        values[key] = picked
      } else {
        const val = typed || chosen[i][0] || ''
        answers[q.header] = val
        values[key] = val
      }
    })
    answerPermission(agentId, permission.id, true, { updatedInput: { ...permission.input, answers, values } })
  }

  return (
    <Card
      icon={<CircleDot className="text-primary" />}
      title={t(permission.title)}
      source={source}
      collapsed={collapsed}
      onToggle={() => setCollapsed((c) => !c)}
    >
      <div className="scroll-thin flex max-h-[480px] flex-col gap-4 overflow-y-auto">
        {questions.map((q, qi) => (
          <div key={qi} className="flex flex-col gap-2">
            {q.header && q.header !== q.question && (
              <span className="text-[12px] font-medium text-muted-foreground">{q.header}</span>
            )}
            <p className="selectable text-[14px] leading-5">{q.question}</p>
            {q.options.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {q.options.map((o) => (
                  <Option
                    key={o.label}
                    label={o.label === 'Yes' || o.label === 'No' ? t(o.label) : o.label}
                    detail={o.description}
                    multi={q.multi}
                    on={chosen[qi].includes(o.label)}
                    onClick={() => pick(qi, o.label, q.multi)}
                  />
                ))}
              </div>
            )}
            {(q.options.length === 0 || q.allowOther !== false) && (
              <input
                value={other[qi]}
                onFocus={touch}
                onChange={(e) => {
                  const val = e.target.value
                  setOther((list) => list.map((v, i) => (i === qi ? val : v)))
                  if (!q.multi && val.trim()) setChosen((c) => c.map((list, i) => (i === qi ? [] : list)))
                }}
                placeholder={q.options.length ? t('Other…') : t('Your answer')}
                className="h-9 rounded-lg border bg-background px-3 text-[14px] outline-none placeholder:text-muted-foreground focus:border-primary/60"
              />
            )}
          </div>
        ))}
      </div>
      <div className="flex gap-2">
        <Button className={BIG} disabled={!answered} onClick={submit}>
          <Check />
          {t('Submit')}
        </Button>
        <Button variant="secondary" className={BIG} onClick={() => answerPermission(agentId, permission.id, false)}>
          {t('Dismiss')}
        </Button>
        <AutoResolveCountdown permission={permission} />
      </div>
    </Card>
  )
}

const MAX_PREVIEW_CHARS = 12_000
const clipPreview = (s: string) => (s.length <= MAX_PREVIEW_CHARS ? s : `${s.slice(0, MAX_PREVIEW_CHARS)}\n…`)

function detailStr(d: Record<string, unknown>, key: string): string | undefined {
  return typeof d[key] === 'string' && d[key] ? (d[key] as string) : undefined
}

/** Structured preview of what a tool permission will do (command, file write, edit diff). */
function PermissionPreview({ permission }: { permission: Permission }) {
  const d = permission.detail
  if (!d) return null
  switch (permission.detailType) {
    case 'shell': {
      const cmd = detailStr(d, 'command')
      const cwd = detailStr(d, 'cwd')
      if (!cmd) return null
      return (
        <div className="flex flex-col gap-1.5">
          {cwd && (
            <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground">
              <SquareTerminal className="size-3.5 shrink-0" />
              <span className="selectable truncate font-mono">{cwd}</span>
            </div>
          )}
          <div className="scroll-thin max-h-44 overflow-auto rounded-lg border bg-secondary px-3 py-2">
            <pre className="selectable font-mono text-[12.5px] leading-[18px] break-words whitespace-pre-wrap text-foreground">
              {clipPreview(`$ ${cmd}`)}
            </pre>
          </div>
        </div>
      )
    }
    case 'edit':
    case 'write': {
      const path = detailStr(d, 'filePath')
      const diffLines = permission.detailType === 'edit' || detailStr(d, 'unifiedDiff') ? diffEntriesOf(d) : []
      const content = permission.detailType === 'write' ? detailStr(d, 'content') : undefined
      if (!path && !diffLines.length && !content) return null
      const added = typeof d.addedLines === 'number' ? d.addedLines : 0
      const removed = typeof d.removedLines === 'number' ? d.removedLines : 0
      const Icon = permission.detailType === 'write' ? FileText : Pencil
      let chars = 0
      const shown = []
      let cut = false
      for (const line of diffLines) {
        chars += line.text.length
        if (chars > MAX_PREVIEW_CHARS) {
          cut = true
          break
        }
        shown.push(line)
      }
      return (
        <div className="flex flex-col gap-1.5">
          {path && (
            <div className="flex min-w-0 items-center gap-1.5">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="selectable min-w-0 flex-1 font-mono text-[12.5px] break-all text-foreground">
                {path}
              </span>
              {(added > 0 || removed > 0) && (
                <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] font-medium">
                  {added > 0 && <span className="text-(--ok)">+{added}</span>}
                  {removed > 0 && <span className="text-(--danger)">-{removed}</span>}
                </span>
              )}
            </div>
          )}
          {shown.length > 0 ? (
            <div className="scroll-thin max-h-56 overflow-auto rounded-lg border bg-secondary py-1 font-mono text-[12px] leading-[18px]">
              {shown.map((line, i) => (
                <div
                  key={i}
                  className={cn(
                    'px-3 break-words whitespace-pre-wrap',
                    line.kind === 'add' && 'bg-(--ok)/12 text-(--ok)',
                    line.kind === 'del' && 'bg-(--danger)/12 text-(--danger)',
                    (line.kind === 'hunk' || line.kind === 'meta') && 'text-muted-foreground',
                  )}
                >
                  {line.text || ' '}
                </div>
              ))}
              {cut && <div className="px-3 text-muted-foreground">…</div>}
            </div>
          ) : content ? (
            <div className="scroll-thin max-h-56 overflow-auto rounded-lg border bg-secondary px-3 py-2">
              <pre className="selectable font-mono text-[12px] leading-[18px] break-words whitespace-pre-wrap text-foreground">
                {clipPreview(content)}
              </pre>
            </div>
          ) : null}
        </div>
      )
    }
    case 'read': {
      const path = detailStr(d, 'filePath')
      if (!path) return null
      return (
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-secondary px-3 py-2">
          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="selectable min-w-0 flex-1 font-mono text-[12.5px] break-all text-foreground">{path}</span>
        </div>
      )
    }
    case 'fetch': {
      const url = detailStr(d, 'url')
      if (!url) return null
      return (
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-secondary px-3 py-2">
          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="selectable min-w-0 flex-1 font-mono text-[12.5px] break-all text-foreground">{url}</span>
        </div>
      )
    }
    case 'search': {
      const q = detailStr(d, 'query')
      if (!q) return null
      return (
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-secondary px-3 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="selectable min-w-0 flex-1 font-mono text-[12.5px] break-all text-foreground">{q}</span>
        </div>
      )
    }
    default:
      return null
  }
}

/** The first thing the agent waits on you for, over the composer: a question form, a plan to approve, or a tool to allow. */
export function PermissionCard({
  agentId,
  permission,
  source,
}: {
  agentId: string
  permission: Permission
  source?: PermissionSource
}) {
  const questions = questionsOf(permission.input)
  if (questions?.length && (permission.kind === 'question' || permission.actions.length === 0)) {
    return <Questions key={permission.id} agentId={agentId} permission={permission} source={source} />
  }
  const urlTarget =
    permission.kind === 'url' && typeof permission.input?.url === 'string' && permission.input.url.trim()
      ? permission.input.url.trim()
      : null
  if (urlTarget) {
    return (
      <Card icon={<ExternalLink className="text-primary" />} title={t(permission.title)} source={source}>
        {permission.description && (
          <p className="selectable text-[13.5px] leading-5 text-foreground">{permission.description}</p>
        )}
        <div className="flex items-center gap-2 rounded-lg border bg-secondary px-3 py-2">
          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
            {urlTarget}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2.5 text-[12px]"
            onClick={() => void window.aries.openExternal(urlTarget)}
          >
            <ExternalLink className="size-3" />
            {t('Open link')}
          </Button>
        </div>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const plan = typeof permission.input?.plan === 'string' && permission.input.plan.trim() ? permission.input.plan : null
  if (plan) {
    return (
      <Card icon={<ListTodo className="text-primary" />} title={t('Plan ready for review')} source={source}>
        <div className="scroll-thin max-h-80 overflow-y-auto [&_.selectable]:text-[14px] [&_.selectable]:leading-[21px]">
          <Markdown text={plan} />
        </div>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const isQuestion = permission.kind === 'question'
  const preview = !isQuestion ? <PermissionPreview permission={permission} /> : null
  const hasRichDetail =
    !isQuestion &&
    !!permission.detail &&
    ((permission.detailType === 'shell' && !!detailStr(permission.detail, 'command')) ||
      ((permission.detailType === 'edit' || permission.detailType === 'write') &&
        (!!detailStr(permission.detail, 'filePath') ||
          !!detailStr(permission.detail, 'unifiedDiff') ||
          !!detailStr(permission.detail, 'content') ||
          diffEntriesOf(permission.detail).length > 0)) ||
      (permission.detailType === 'read' && !!detailStr(permission.detail, 'filePath')) ||
      (permission.detailType === 'fetch' && !!detailStr(permission.detail, 'url')) ||
      (permission.detailType === 'search' && !!detailStr(permission.detail, 'query')))
  return (
    <Card
      icon={isQuestion ? <CircleDot className="text-primary" /> : <TriangleAlert className="text-(--warn)" />}
      title={t(permission.title)}
      warning={!isQuestion}
      source={source}
    >
      {hasRichDetail ? (
        preview
      ) : permission.description ? (
        <div className="rounded-lg bg-secondary px-3 py-2">
          <p
            className="selectable font-mono text-[12.5px] leading-[18px] break-all whitespace-pre-wrap text-foreground"
            style={{ display: '-webkit-box', WebkitLineClamp: 8, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
          >
            {permission.description}
          </p>
        </div>
      ) : null}
      {permission.warning && (
        <div className="flex items-start gap-2 rounded-lg border border-(--dot-warn)/40 bg-(--warn)/8 px-3 py-2 text-[12.5px] leading-[18px] text-(--warn)">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span className="selectable flex-1 whitespace-pre-wrap">{permission.warning}</span>
        </div>
      )}
      <Actions agentId={agentId} permission={permission} />
    </Card>
  )
}
