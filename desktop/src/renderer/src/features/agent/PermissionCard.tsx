import { Check, CircleDot, ListTodo, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/i18n'
import { type Permission, questionsOf } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { answerPermission } from '@/store/app'
import { Markdown } from '../timeline/Markdown'

const BIG = 'h-[34px] px-3.5 text-[14px]'

/** A card over the composer: its glyph and title, then what it asks. */
function Card({
  icon,
  title,
  warning,
  children,
}: {
  icon: React.ReactNode
  title: string
  warning?: boolean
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
      <div className="flex items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
        {icon}
        <span className="flex-1 text-[14px] font-medium">{title}</span>
      </div>
      {children}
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

/** A form for an agent's questions: options as choices (one or several), an "Other" answer, and Submit / Dismiss. */
function Questions({ agentId, permission }: { agentId: string; permission: Permission }) {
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

  const pick = (q: number, label: string, multi: boolean) => {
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
    <Card icon={<CircleDot className="text-primary" />} title={t(permission.title)}>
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
      </div>
    </Card>
  )
}

/** The first thing the agent waits on you for, over the composer: a question form, a plan to approve, or a tool to allow. */
export function PermissionCard({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input)
  if (questions?.length && (permission.kind === 'question' || permission.actions.length === 0)) {
    return <Questions key={permission.id} agentId={agentId} permission={permission} />
  }
  const plan = typeof permission.input?.plan === 'string' && permission.input.plan.trim() ? permission.input.plan : null
  if (plan) {
    return (
      <Card icon={<ListTodo className="text-primary" />} title={t('Plan ready for review')}>
        <div className="scroll-thin max-h-80 overflow-y-auto [&_.selectable]:text-[14px] [&_.selectable]:leading-[21px]">
          <Markdown text={plan} />
        </div>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const isQuestion = permission.kind === 'question'
  return (
    <Card
      icon={isQuestion ? <CircleDot className="text-primary" /> : <TriangleAlert className="text-(--warn)" />}
      title={t(permission.title)}
      warning={!isQuestion}
    >
      {permission.description && (
        <div className="rounded-lg bg-secondary px-3 py-2">
          <p
            className="selectable font-mono text-[12.5px] leading-[18px] break-all whitespace-pre-wrap text-foreground"
            style={{ display: '-webkit-box', WebkitLineClamp: 8, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
          >
            {permission.description}
          </p>
        </div>
      )}
      <Actions agentId={agentId} permission={permission} />
    </Card>
  )
}
